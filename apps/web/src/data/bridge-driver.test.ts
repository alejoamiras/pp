import type { Address, Hex, TypedDataDefinition } from "viem"
import type { Refusal } from "./actions"
import { describe, expect, test, vi } from "vitest"
import type { AztecAddress, BridgeRecordView, PoolNoteView, StaleRootCode } from "./stack-types"
import {
	awaitsApproval,
	type Bridgeable,
	createBridgeDriver,
	createOutstanding,
	type LiveContext,
	PREFLIGHT_FRESH_MS,
	PROVE_DEADLINE_MS,
	type SubmitInput,
} from "./bridge-driver"
import { awaitsWallet, type BridgeEvent, type BridgeMachine, bridgeReducer, initialBridge } from "./bridge-machine"
import { openOwnerSession } from "./chain"
import { BridgeFailure, messageOf, ProviderError, type UiCode } from "./errors"
import { bridgeView } from "./model"
import { screenMode } from "./screen"
import { FIXTURE_PAGE } from "../test-utils/page"
import type { ClaimHooks, L1Port, Proved, Sent, Session, SessionPort, SignStep } from "./ports"
import { type Eip1193Provider, guardedProvider } from "./wallet/guarded-provider"
import { virtualTimer } from "../test-utils/timer"
import { createSendLock } from "./send-lock"

const OWNER: Address = "0x00000000000000000000000000000000000000a1"
const SENDER: Address = "0x00000000000000000000000000000000000000b2"
const OTHER: Address = "0x00000000000000000000000000000000000000c3"
const RECIPIENT = `0x${"1c".repeat(32)}` as AztecAddress
const NOTE: PoolNoteView = { commitment: 7n, label: 3n, value: 100n, asset: OTHER, status: "approved" }
const MINED: BridgeRecordView = { id: "r1", nullifier: 9n, recipient: RECIPIENT, amount: 70n, step: "mined" }
const CLAIMABLE: BridgeRecordView = { ...MINED, step: "claimable" }
const INPUT: SubmitInput = { note: NOTE, amount: 70n, recipient: RECIPIENT }
/** A wallet whose events report the owner on 31337, under the page's latest sign-in. */
const STEADY = { selected: () => ({ account: OWNER, chainId: 31337 }), current: () => true }

type Gate = "preflight" | "prove" | "reprove" | "claim" | "wallet"

/**
 * A fake session whose calls can be held at named gates. Its submit sends through the guarded wallet
 * with the driver's `handoff`, as the stack adapter will, so `sent` counts what reached the wallet.
 */
function harness(
	script: {
		reproves?: StaleRootCode[]
		submitThrows?: unknown
		afterSend?: unknown
		claim?: () => Promise<Sent>
		/** Logs each frame in `order` and runs at it. */
		onFrame?: (ctx: LiveContext) => void
	} = {},
) {
	const ctx: { -readonly [K in keyof LiveContext]: LiveContext[K] } = {
		owner: OWNER,
		account: SENDER,
		selected: SENDER,
		demo: false,
		chainId: 31337,
		deployment: "31337:portal:hub",
		epoch: 1,
		aztecAccounts: [RECIPIENT],
	}
	const order: string[] = []
	const sent: string[] = []
	const gates = new Map<Gate, { reached: () => void; open: Promise<void> }>()
	const opened = new Map<Gate, () => void>()
	const reached = new Map<Gate, Promise<void>>()
	const hold = (g: Gate) => {
		let reach = () => {}
		reached.set(g, new Promise<void>((r) => (reach = r)))
		gates.set(g, { reached: reach, open: new Promise<void>((r) => opened.set(g, r)) })
	}
	const pass = async (g: Gate) => {
		order.push(g)
		const gate = gates.get(g)
		if (!gate) return
		gate.reached()
		await gate.open
	}
	const wallet: Eip1193Provider = {
		async request({ method }) {
			sent.push(method)
			const gate = gates.get("wallet")
			if (gate) {
				gate.reached()
				await gate.open
			}
			return `0x${"ab".repeat(32)}`
		},
	}
	const submitOpts: unknown[] = []
	const session: Session = {
		owner: OWNER,
		notes: async () => [NOTE],
		nullifierOf: async (c) => c + 1n,
		preflight: async () => pass("preflight"),
		warmUp: async () => {},
		prove: vi.fn(async () => {
			await pass("prove")
			return { note: NOTE.commitment, label: NOTE.label, amount: 70n, change: 30n } as Proved
		}),
		cancelProve: vi.fn(),
		submit: vi.fn(async (_p, a, on, o) => {
			submitOpts.push(o)
			if (script.submitThrows) throw script.submitThrows
			for (const code of script.reproves ?? []) on.reproving(code)
			if (script.reproves) await pass("reprove")
			await guardedProvider(wallet, on.handoff).request({ method: "eth_sendTransaction", params: [{ from: a.sender }] })
			if (script.afterSend) throw script.afterSend
			return MINED
		}),
		waitClaimable: async () => {},
		claim: vi.fn(async (_id: string, on: ClaimHooks): Promise<Sent> => {
			await pass("claim")
			on.handoff()
			sent.push("sendTx")
			return script.claim ? script.claim() : { txHash: "0xcc", status: "success" }
		}),
		records: async () => [],
		recover: async () => [],
		l1TxState: async () => "unknown",
		ethBalance: async () => ({ wei: 10n ** 18n, at: 0n }),
		registrationStep: async () => ({ status: "registered" }),
		sendRegistration: async () => {
			throw new Error("unused")
		},
		registrationReceipt: async () => null,
		close: () => {},
	}
	const timer = virtualTimer()
	let claimRefused: Refusal | null = null
	let waits: UiCode | null = null
	// One per page, as `useBridgeFlow` keeps it: every driver the page creates shares it.
	const outstanding = createOutstanding(createSendLock())
	const make = () =>
		createBridgeDriver({
			session,
			deployment: { id: ctx.deployment, chainId: 31337 },
			timer,
			frame: async () => {
				if (!script.onFrame) return
				order.push("frame")
				script.onFrame(ctx)
			},
			context: () => ({ ...ctx, aztecAccounts: [...ctx.aztecAccounts] }),
			claimRefusal: () => claimRefused,
			sendRefusal: () => waits,
			outstanding,
		})
	let driver = make()
	let m: BridgeMachine = initialBridge
	const events: BridgeEvent[] = []
	const dispatch = (e: BridgeEvent) => {
		events.push(e)
		m = bridgeReducer(m, e)
	}
	let run = new AbortController()
	return {
		ctx,
		session,
		timer,
		order,
		sent,
		submitOpts,
		hold,
		reached: (g: Gate) => reached.get(g) as Promise<void>,
		open: (g: Gate) => opened.get(g)?.(),
		denyClaim: () => {
			claimRefused = "NOT_GRANTED"
		},
		/** What the page answers for the claim on a build that refuses it, whatever the grant. */
		refuseClaim: (why: Refusal) => {
			claimRefused = why
		},
		/** What the page's other Aztec sends answer for a claim into any recipient. */
		claimWaits: (code: UiCode | null) => {
			waits = code
		},
		lock: outstanding.lock,
		preflight: (recipient: string = RECIPIENT) => driver.preflight(recipient, dispatch, run.signal),
		submit: (input: SubmitInput = INPUT, flags: { acceptUncertain?: true } = {}) => driver.submit(input, dispatch, run.signal, flags),
		check: (recipient: string = RECIPIENT, shown?: BridgeRecordView) =>
			driver.check({ note: NOTE, recipient, ...(shown ? { shown } : {}) }, dispatch, run.signal),
		/** Check again on a verified bridge with no note on screen. */
		checkShown: (shown: BridgeRecordView) => driver.check({ note: null, recipient: shown.recipient, shown }, dispatch, run.signal),
		claim: (r: BridgeRecordView = CLAIMABLE) => driver.claim(r, dispatch, run.signal),
		/** A claim under `signal`, as a callback from a run the page already replaced would make. */
		claimOn: (signal: AbortSignal, r: BridgeRecordView = CLAIMABLE) => driver.claim(r, dispatch, signal),
		signal: () => run.signal,
		/** What opening another bridge does: aborts the running flow and resets the screen. */
		supersede: () => {
			run.abort()
			run = new AbortController()
			dispatch({ type: "reset" })
		},
		/** What signing out and back in does: the running flow is aborted and a new driver takes over. */
		newSession: () => {
			run.abort()
			run = new AbortController()
			dispatch({ type: "reset" })
			driver = make()
		},
		follow: (r: BridgeRecordView, signal = run.signal) => driver.follow(r, dispatch, signal),
		/** What Open of a listed bridge does (`useBridgeFlow`'s `resume`): a fresh run and screen, its record on it, then its follow. */
		resume: (r: BridgeRecordView) => {
			run.abort()
			run = new AbortController()
			dispatch({ type: "reset" })
			dispatch({ type: "record", record: r })
			return driver.follow(r, dispatch, run.signal)
		},
		holdNotes: (notes: ReadonlySet<bigint>) => driver.hold(notes),
		machine: () => m,
		events,
		/** Puts the machine where a claim starts. */
		atClaimable: () => {
			m = { ...initialBridge, step: "claimable", phase: "ready", record: CLAIMABLE }
		},
	}
}

const CHANGES = {
	account: (c: LiveContext) => Object.assign(c, { account: OTHER, selected: OTHER }),
	chain: (c: LiveContext) => Object.assign(c, { chainId: 1 }),
	aztec: (c: LiveContext) => Object.assign(c, { epoch: 2 }),
	owner: (c: LiveContext) => Object.assign(c, { owner: OTHER }),
	deployment: (c: LiveContext) => Object.assign(c, { deployment: "1:portal:hub" }),
	recipient: (c: LiveContext) => Object.assign(c, { aztecAccounts: [] }),
} as const
const CHANGE_KINDS = Object.keys(CHANGES) as (keyof typeof CHANGES)[]
const HELD_CHANGES = (["preflight", "prove", "reprove"] as const).flatMap((gate) => CHANGE_KINDS.map((change) => [gate, change] as const))

test("approval alone stands in the way only while at least one note is left out and every one left out waits for it", () => {
	const figure = (left: Bridgeable["left"]): Bridgeable => ({
		max: 0n,
		left,
		maxBatch: 4,
		input: { notes: [], asset: OTHER, busy: new Set(), maxBatch: 4 },
	})
	const waiting = { note: 1n, why: "not-approved" } as const
	expect(awaitsApproval(figure([waiting]))).toBe(true)
	expect(awaitsApproval(figure([waiting, { note: 2n, why: "busy" }]))).toBe(false)
	expect(awaitsApproval(figure([]))).toBe(false)
})

describe("each refusal sends nothing", () => {
	// Fails if a build that refuses the claim, as one without an exit co-signer refuses every send, lets a bridge, its
	// retry or a resumed bridge's claim reach a wallet: the page reads that refusal before any proof or send.
	test("where the build refuses the claim, Submit, its retry and a resumed bridge's claim send nothing", async () => {
		const h = harness()
		h.refuseClaim("READ_ONLY")
		await h.preflight()
		await h.submit()
		await h.submit(INPUT, { acceptUncertain: true })
		await h.resume(CLAIMABLE)
		await h.claim()
		for (const step of [h.session.prove, h.session.submit, h.session.claim]) expect(step).not.toHaveBeenCalled()
		expect(h.sent).toEqual([])
		expect(h.machine().notices.at(-1)).toEqual({ kind: "refused", code: "READ_ONLY" })
	})

	test("a failed preflight stops the Submit that re-runs it", async () => {
		const h = harness()
		h.session.preflight = async () => {
			throw new BridgeFailure("FEE_PATH_FAILED")
		}
		await h.preflight()
		expect(h.machine().failure?.code).toBe("FEE_PATH_FAILED")
		await h.submit()
		expect(h.machine().failure).toMatchObject({ code: "FEE_PATH_FAILED", offer: "prepare-again" })
		expect(h.session.prove).not.toHaveBeenCalled()
		expect(h.sent).toEqual([])
	})

	test.each(["preflight", "warmUp"] as const)("an uncoded failure of the %s reads NOT_SENT and offers a retry", async (step) => {
		const h = harness()
		h.session[step] = async () => {
			throw new Error("the node's socket closed")
		}
		await h.preflight()
		expect(h.machine().failure).toMatchObject({ code: "NOT_SENT", during: "preparing", offer: "prepare-again" })
		expect(h.session.prove).not.toHaveBeenCalled()
		expect(h.sent).toEqual([])
	})

	// Before an amount is chosen there is no attempt to submit again: an offer that would starts the form over.
	test.each([
		["NOT_SENT", "prepare-again"],
		["PROVING_FILES_FAILED", "prepare-again"],
		["RPC_FAILED", "prepare-again"],
		["RPC_INCONSISTENT", "prepare-again"],
		["DEPLOYMENT_MISMATCH", "prepare-again"],
		["CHAIN_MISMATCH", "prepare-again"],
		["SENDER_IS_OWNER", "prepare-again"],
		["FEE_PATH_FAILED", "prepare-again"],
		["SPONSOR_SHORT", "prepare-again"],
		// The signer check: a stop like any other, whose retry the page's verdict withholds while it stands.
		["SIGNER_UNREACHABLE", "prepare-again"],
		["SIGNER_BUSY", "prepare-again"],
		["SIGNER_UNTRUSTED", "prepare-again"],
		["NOT_GRANTED", "none"],
		["UNKNOWN", "none"],
	] as const)("a preflight that fails with %s offers %s", async (code, offer) => {
		const h = harness()
		h.session.preflight = async () => {
			throw code === "NOT_SENT" ? new Error("the node's socket closed") : new BridgeFailure(code)
		}
		await h.preflight()
		expect(h.machine().failure).toMatchObject({ code, during: "preparing", offer })
	})

	test.each([
		["chain mismatch", (h: ReturnType<typeof harness>) => Object.assign(h.ctx, { chainId: 1 }), INPUT, "CHAIN_MISMATCH"],
		["sender is the owner", (h: ReturnType<typeof harness>) => Object.assign(h.ctx, { account: OWNER }), INPUT, "SENDER_IS_OWNER"],
		["invalid recipient", () => {}, { ...INPUT, recipient: "0x1234" }, "RECIPIENT_INVALID"],
		["recipient outside the wallet", () => {}, { ...INPUT, recipient: `0x${"2d".repeat(32)}` }, "RECIPIENT_NOT_IN_WALLET"],
		["amount above the note", () => {}, { ...INPUT, amount: 101n }, "AMOUNT_INVALID"],
		["a zero amount", () => {}, { ...INPUT, amount: 0n }, "AMOUNT_INVALID"],
		["a note the pool withdrew", () => {}, { ...INPUT, note: { ...NOTE, status: "revoked" } }, "NOTE_NOT_BRIDGEABLE"],
		["an empty note", () => {}, { ...INPUT, note: { ...NOTE, value: 0n } }, "NOTE_NOT_BRIDGEABLE"],
		["a closed session", (h: ReturnType<typeof harness>) => Object.assign(h.ctx, { owner: null }), INPUT, "SESSION_CLOSED"],
		["no Ethereum account", (h: ReturnType<typeof harness>) => Object.assign(h.ctx, { account: null }), INPUT, "NO_SENDER"],
		["no Aztec connection", (h: ReturnType<typeof harness>) => Object.assign(h.ctx, { epoch: null }), INPUT, "RECIPIENT_NOT_IN_WALLET"],
	] as const)("%s", async (_name, arrange, input, code) => {
		const h = harness()
		arrange(h)
		expect(await h.submit(input)).toBeNull()
		expect(h.machine().notices.at(-1)).toEqual({ kind: "refused", code })
		expect(h.order).toEqual([])
		expect(h.session.submit).not.toHaveBeenCalled()
	})

	test("a wallet on another chain is never asked for the derivation signature", async () => {
		const signTypedData = vi.fn(async () => "0x00" as const)
		const l1 = { accounts: async () => [OWNER], chainId: async () => 1, signTypedData } as unknown as L1Port
		const open = vi.fn()
		expect(await openOwnerSession({ l1, sessions: { open } as unknown as SessionPort, chainId: 31337, ...STEADY })).toEqual({
			ok: false,
			code: "CHAIN_MISMATCH",
		})
		expect(signTypedData).not.toHaveBeenCalled()
		expect(open).not.toHaveBeenCalled()
	})

	test("a chain switched after the check but before the session asks to sign is never signed on", async () => {
		const chains = [31337, 1]
		const signTypedData = vi.fn(async () => "0x00" as const)
		const l1 = { accounts: async () => [OWNER], chainId: async () => chains.shift() ?? 1, signTypedData } as unknown as L1Port
		const sessions = {
			open: async (a: { sign(td: TypedDataDefinition, step: SignStep): Promise<Hex> }) => {
				await a.sign({} as TypedDataDefinition, "pool")
				return {} as Session
			},
		} as unknown as SessionPort
		expect(await openOwnerSession({ l1, sessions, chainId: 31337, ...STEADY })).toEqual({ ok: false, code: "CHAIN_MISMATCH" })
		expect(signTypedData).not.toHaveBeenCalled()
	})

	test("an account switched while the session reads before signing, or a newer sign-in, never reaches the wallet", async () => {
		const selected = { account: OWNER as Address | null, chainId: 31337 as number | null }
		// The page would tell the user to approve a signature the wallet is never asked for.
		const waiting = vi.fn()
		let release = () => {}
		const reads: Promise<void>[] = [Promise.resolve(), new Promise<void>((r) => (release = r))]
		const signTypedData = vi.fn(async () => "0x00" as const)
		const l1 = {
			accounts: async () => [OWNER],
			chainId: async () => {
				await reads.shift()
				return 31337
			},
			signTypedData,
		} as unknown as L1Port
		const sessions = {
			open: async (a: { sign(td: TypedDataDefinition, step: SignStep): Promise<Hex> }) => {
				await a.sign({} as TypedDataDefinition, "pool")
				return {} as Session
			},
		} as unknown as SessionPort
		// eth_accounts answers first; the wallet reports the switch before eth_chainId answers.
		const opening = openOwnerSession({ l1, sessions, chainId: 31337, selected: () => selected, current: () => true, waiting })
		await new Promise((r) => setTimeout(r, 0))
		selected.account = OTHER
		release()
		expect(await opening).toEqual({ ok: false, code: "CONTEXT_CHANGED" })
		const superseded = openOwnerSession({
			l1,
			sessions,
			chainId: 31337,
			selected: () => ({ ...selected, account: OWNER }),
			current: () => false,
			waiting,
		})
		expect(await superseded).toEqual({ ok: false, code: "CONTEXT_CHANGED" })
		expect([signTypedData.mock.calls.length, waiting.mock.calls.length]).toEqual([0, 0])
	})

	test("a bridge made under the demo choice sends nothing once the choice is cleared, even with the wallet on the dev address", async () => {
		const h = harness()
		// The wallet itself selects the dev account, so clearing the choice leaves the sender unchanged.
		Object.assign(h.ctx, { account: OTHER, selected: OTHER, demo: true })
		h.hold("prove")
		const run = h.submit()
		await h.reached("prove")
		Object.assign(h.ctx, { demo: false })
		h.open("prove")
		await run
		expect(h.sent).toEqual([])
		expect(h.machine().failure?.code).toBe("CONTEXT_CHANGED")
	})

	test("a wallet change before viem's second send method reports the change, not a decline", async () => {
		const h = harness()
		h.session.submit = vi.fn(async (_p, a, on) => {
			const wallet: Eip1193Provider = {
				async request({ method }) {
					if (method !== "eth_sendTransaction") return `0x${"ab".repeat(32)}`
					Object.assign(h.ctx, { account: OTHER, selected: OTHER })
					throw Object.assign(new Error("the method does not exist"), { code: -32601 })
				},
			}
			// viem 2.57.1 retries a -32601 as wallet_sendTransaction, which runs the handoff again.
			const guarded = guardedProvider(wallet, on.handoff)
			const params = [{ from: a.sender }]
			await guarded
				.request({ method: "eth_sendTransaction", params })
				.catch(() => guarded.request({ method: "wallet_sendTransaction", params }))
			return MINED
		})
		await h.submit()
		expect(h.machine().failure?.code).toBe("CONTEXT_CHANGED")
		expect(h.machine().notices).not.toContainEqual({ kind: "declined" })
		// Neither method sent: the stop is before the handoff, and Submitted is the step it failed.
		expect(h.machine().failure?.during).toBe("prepared")
		expect(bridgeView(h.machine(), FIXTURE_PAGE).steps.find((s) => s.key === "submitted")?.status).toBe("failed")
	})

	// Fails if a send the wallet failed with an error viem falls back after, which may follow a broadcast, stops as one
	// before the handoff when the wallet changes before that fallback.
	test.each([-32000, -32602])("a wallet change before viem's fallback after a %i keeps the stop after the handoff", async (code) => {
		const h = harness()
		h.session.submit = vi.fn(async (_p, a, on) => {
			const wallet: Eip1193Provider = {
				async request({ method }) {
					if (method !== "eth_sendTransaction") return `0x${"ab".repeat(32)}`
					Object.assign(h.ctx, { account: OTHER, selected: OTHER })
					throw Object.assign(new Error("the wallet failed the send"), { code })
				},
			}
			const guarded = guardedProvider(wallet, on.handoff)
			const params = [{ from: a.sender }]
			await guarded
				.request({ method: "eth_sendTransaction", params })
				.catch(() => guarded.request({ method: "wallet_sendTransaction", params }))
			return MINED
		})
		await h.submit()
		expect(h.machine().failure?.during).toBe("submitted")
		expect(h.machine().failure?.code).not.toBe("CONTEXT_CHANGED")
	})

	test("a second Submit for the note is ignored", async () => {
		const h = harness()
		h.hold("prove")
		const first = h.submit()
		await h.reached("prove")
		expect(await h.submit()).toBeNull()
		h.open("prove")
		await first
		expect(h.session.submit).toHaveBeenCalledTimes(1)
		expect(h.sent).toEqual(["eth_sendTransaction"])
	})

	test.each(HELD_CHANGES)("a change while %s is held (%s) sends nothing", async (gate, change) => {
		const h = harness(gate === "reprove" ? { reproves: ["ASP_ROOT_STALE"] } : {})
		h.hold(gate)
		const run = h.submit()
		await h.reached(gate)
		CHANGES[change](h.ctx)
		h.open(gate)
		await run
		expect(h.sent).toEqual([])
		if (gate !== "reprove") expect(h.session.submit).not.toHaveBeenCalled()
		if (gate === "preflight") expect(h.events.map((e) => e.type)).not.toContain("proving")
		expect(h.machine().failure).toMatchObject({ code: "CONTEXT_CHANGED", offer: "prepare-again" })
		expect(bridgeView(h.machine(), FIXTURE_PAGE).message).toBe("Your wallet changed; nothing was sent.")
	})

	test.each(CHANGE_KINDS)("a change while the claim build is held (%s) sends nothing", async (change) => {
		const h = harness()
		h.atClaimable()
		h.hold("claim")
		const run = h.claim()
		await h.reached("claim")
		CHANGES[change](h.ctx)
		h.open("claim")
		await run
		expect(h.sent).toEqual([])
		expect(h.machine().failure).toMatchObject({ code: "CONTEXT_CHANGED", offer: "claim" })
	})

	test("a claim grant withdrawn while the claim build is held sends nothing", async () => {
		const h = harness()
		h.atClaimable()
		h.hold("claim")
		const run = h.claim()
		await h.reached("claim")
		h.denyClaim()
		h.open("claim")
		await run
		expect(h.sent).toEqual([])
		expect(h.machine().failure).toMatchObject({ code: "NOT_GRANTED", offer: "claim" })
	})

	test("a claim holds the page's send lock until its outcome, so a second claim meanwhile waits with CLAIM_BUSY", async () => {
		const h = harness()
		h.atClaimable()
		h.hold("claim")
		const run = h.claim()
		await h.reached("claim")
		expect(h.lock.holder()).toBe("claim")
		await h.claim({ ...CLAIMABLE, id: "r2" })
		expect(h.events.at(-1)).toEqual({ type: "refused", code: "CLAIM_BUSY" })
		h.open("claim")
		await run
		expect(h.session.claim).toHaveBeenCalledTimes(1)
		expect(h.lock.holder()).toBeNull()
	})

	test("a claim abandoned before its handoff frees the page's send at once and sends nothing", async () => {
		const h = harness()
		h.atClaimable()
		h.hold("claim")
		const run = h.claim()
		await h.reached("claim")
		expect(h.lock.holder()).toBe("claim")
		h.supersede()
		expect(h.lock.holder()).toBeNull()
		h.open("claim")
		await run
		expect(h.sent).toEqual([])
	})

	test("a claim started under a run already replaced never holds the page's send", async () => {
		const h = harness()
		h.atClaimable()
		const stale = h.signal()
		h.supersede()
		h.hold("claim")
		const run = h.claimOn(stale)
		await h.reached("claim")
		expect(h.lock.holder()).toBeNull()
		h.open("claim")
		await run
		expect(h.sent).toEqual([])
	})

	test("a claim the page's other Aztec sends hold is refused with their reason and sends nothing", async () => {
		const h = harness()
		h.atClaimable()
		h.claimWaits("WAIT_FINALITY")
		await h.claim()
		expect(h.events.at(-1)).toEqual({ type: "refused", code: "WAIT_FINALITY" })
		expect(h.session.claim).not.toHaveBeenCalled()
		expect(h.lock.holder()).toBeNull()
	})

	test("a claim is bound to the connection it started under", async () => {
		const h = harness()
		h.atClaimable()
		await h.claim()
		expect(h.session.claim).toHaveBeenCalledWith(CLAIMABLE.id, expect.objectContaining({ epoch: 1 }), {
			from: CLAIMABLE.recipient,
			amounts: [CLAIMABLE.amount],
			receipts: [CLAIMABLE.receipt],
		})
	})

	test.each(["reprove", "claim"] as const)("a superseded run held at %s never reaches the wallet or the new screen", async (gate) => {
		const h = harness(gate === "reprove" ? { reproves: ["ASP_ROOT_STALE"] } : {})
		if (gate === "claim") h.atClaimable()
		h.hold(gate)
		const run = gate === "claim" ? h.claim() : h.submit()
		await h.reached(gate)
		h.supersede()
		h.open(gate)
		await run
		expect(h.sent).toEqual([])
		expect(h.machine()).toEqual(initialBridge)
	})

	test("a bridge spends only while the claim stays granted, checked at Submit and at the handoff", async () => {
		const h = harness()
		h.denyClaim()
		await h.submit()
		expect(h.machine().notices.at(-1)).toEqual({ kind: "refused", code: "NOT_GRANTED" })
		expect(h.session.prove).not.toHaveBeenCalled()

		const late = harness({ reproves: ["ASP_ROOT_STALE"] })
		late.hold("reprove")
		const run = late.submit()
		await late.reached("reprove")
		late.denyClaim()
		late.open("reprove")
		await run
		expect(late.sent).toEqual([])
		expect(late.machine().failure?.code).toBe("NOT_GRANTED")
	})

	test("a claim the wallet did not grant is never asked for", async () => {
		const h = harness()
		h.atClaimable()
		h.denyClaim()
		await h.claim()
		expect(h.session.claim).not.toHaveBeenCalled()
		expect(h.machine().notices.at(-1)).toEqual({ kind: "refused", code: "NOT_GRANTED" })
	})

	test("a Submit of the whole note or of one base unit goes through", async () => {
		for (const amount of [NOTE.value, 1n]) expect(await harness().submit({ ...INPUT, amount })).toEqual(MINED)
	})

	test("a claim goes through with the Ethereum wallet still selected as it started, or still unselected", async () => {
		for (const selected of [SENDER, null]) {
			const h = harness()
			h.ctx.selected = selected
			h.atClaimable()
			await h.claim()
			expect(h.machine().step).toBe("claimed")
		}
	})

	test("a preflight refuses an invalid recipient, one outside the wallet and a missing connection before asking the session", async () => {
		const cases = [
			["0x1234", () => {}, "RECIPIENT_INVALID"],
			[RECIPIENT, CHANGES.recipient, "RECIPIENT_NOT_IN_WALLET"],
			[RECIPIENT, (c: LiveContext) => Object.assign(c, { epoch: null }), "RECIPIENT_NOT_IN_WALLET"],
		] as const
		for (const [recipient, arrange, code] of cases) {
			const h = harness()
			arrange(h.ctx)
			await h.preflight(recipient)
			expect(h.machine().notices.at(-1)).toEqual({ kind: "refused", code })
			expect(h.order).toEqual([])
		}
	})

	test.each(["aztec", "recipient"] as const)(
		"a change (%s) before the preflight answers fails it, and the next Submit preflights again",
		async (change) => {
			const h = harness()
			const before = { epoch: h.ctx.epoch, aztecAccounts: h.ctx.aztecAccounts }
			h.hold("preflight")
			const run = h.preflight()
			await h.reached("preflight")
			CHANGES[change](h.ctx)
			h.open("preflight")
			await run
			expect(h.machine().failure).toMatchObject({ code: "CONTEXT_CHANGED", during: "preparing" })
			Object.assign(h.ctx, before)
			await h.submit()
			expect(h.order.filter((g) => g === "preflight")).toHaveLength(2)
		},
	)
})

describe("the bridge driver", () => {
	test("shows each internal re-proof with the root that moved", async () => {
		const h = harness({ reproves: ["KEYSTORE_ROOT_STALE", "ASP_ROOT_STALE"] })
		await h.submit()
		expect(bridgeView(h.machine(), FIXTURE_PAGE).log).toEqual([
			"A root changed (keystore); proving again.",
			"A root changed (allow list); proving again.",
		])
		expect(h.machine().step).toBe("mined")
	})

	test("a prove that never settles hits the 60 s deadline on the injected timer, sends nothing and offers a retry", async () => {
		const h = harness()
		h.hold("prove")
		const run = h.submit()
		await h.reached("prove")
		h.timer.advance(PROVE_DEADLINE_MS - 1)
		await Promise.resolve()
		expect(h.machine().phase).toBe("proving")
		h.timer.advance(1)
		await run
		expect(h.session.cancelProve).toHaveBeenCalledTimes(1)
		expect(h.sent).toEqual([])
		expect(h.machine().failure).toMatchObject({ code: "PROVE_TIMEOUT", offer: "prove-again" })
		expect(bridgeView(h.machine(), FIXTURE_PAGE).message).toBe("Proving took too long; nothing was sent.")
	})

	test("aborting a run whose proof hangs cancels the proof, so the note can be bridged again", async () => {
		const h = harness()
		let calls = 0
		let cancel = () => {}
		h.session.prove = vi.fn(async () => {
			if (++calls > 1) return { note: NOTE.commitment, label: NOTE.label, amount: 70n, change: 30n } as Proved
			return new Promise<Proved>((_, reject) => {
				cancel = () => reject(new Error("cancelled"))
			})
		})
		h.session.cancelProve = vi.fn(() => cancel())
		const run = h.submit()
		await vi.waitFor(() => expect(calls).toBe(1))
		h.supersede()
		await run
		expect(h.session.cancelProve).toHaveBeenCalledTimes(1)
		await h.submit()
		expect(h.sent).toEqual(["eth_sendTransaction"])
		// A finished run's abort must not cancel whatever proof runs next.
		h.supersede()
		expect(h.session.cancelProve).toHaveBeenCalledTimes(1)
	})

	test("an on-chain revert asks the user to prove again", async () => {
		const h = harness({ afterSend: new BridgeFailure("REVERTED", { stale: "STATE_ROOT_STALE" }) })
		await h.submit()
		expect(h.machine().step).toEqual({ error: "REVERTED" })
		expect(h.machine().failure).toMatchObject({
			code: "REVERTED",
			offer: "prove-again",
			during: "submitted",
			stale: "STATE_ROOT_STALE",
		})
		expect(h.session.submit).toHaveBeenCalledTimes(1)
	})

	test("a failure before the handoff reads as exactly what it was, with a hash only when it has one", async () => {
		const failed = async (submitThrows?: unknown) => {
			const h = harness(submitThrows ? { submitThrows } : {})
			if (!submitThrows) h.session.prove = vi.fn(() => Promise.reject(new Error("the worker died")))
			await h.submit()
			return h.machine().failure
		}
		const l1TxHash = `0x${"ef".repeat(32)}` as const
		expect(await failed()).toStrictEqual({ code: "PROVE_FAILED", during: "preparing", offer: "prove-again" })
		expect(await failed(new Error("socket closed"))).toStrictEqual({ code: "RPC_FAILED", during: "prepared", offer: "prove-again" })
		expect(await failed(new BridgeFailure("STALE"))).toStrictEqual({ code: "STALE", during: "prepared", offer: "prove-again" })
		const reverted = await failed(new BridgeFailure("REVERTED", { l1TxHash }))
		expect(reverted).toStrictEqual({ code: "REVERTED", during: "submitted", offer: "prove-again", l1TxHash })
		for (const nothing of [null, undefined]) {
			const h = harness()
			h.session.submit = vi.fn(() => Promise.reject(nothing))
			await h.submit()
			expect(h.machine().failure, String(nothing)).toStrictEqual({ code: "RPC_FAILED", during: "prepared", offer: "prove-again" })
		}
		for (const [readFailure, code] of [
			[new BridgeFailure("RPC_INCONSISTENT"), "RPC_INCONSISTENT"],
			[new Error("socket closed"), "RPC_FAILED"],
		] as const) {
			const h = harness()
			h.session.records = () => Promise.reject(readFailure)
			await h.submit()
			expect(h.machine().failure).toStrictEqual({ code, during: "preparing", offer: "prove-again" })
		}
	})

	test.each(["grant", "account"] as const)(
		"an uncoded failure after the handoff reads UNCERTAIN even once the %s changed",
		async (what) => {
			const h = harness({ afterSend: new Error("receipt lookup failed") })
			h.hold("wallet")
			const run = h.submit()
			await h.reached("wallet")
			if (what === "grant") h.denyClaim()
			else CHANGES.account(h.ctx)
			h.open("wallet")
			await run
			expect(h.machine().failure).toMatchObject({ code: "UNCERTAIN", during: "submitted", offer: "send-again" })
		},
	)

	test("a note consumed elsewhere never sends again; an expired pre-check or a short sponsor runs the pre-check again, any other failure keeps it", async () => {
		const h = harness({ submitThrows: new BridgeFailure("CONSUMED_ELSEWHERE") })
		await h.submit()
		await h.submit()
		expect(h.machine().notices.at(-1)).toEqual({ kind: "refused", code: "CONSUMED_ELSEWHERE" })
		expect(h.session.submit).toHaveBeenCalledTimes(1)
		for (const [code, preflights] of [
			["PREFLIGHT_REQUIRED", 2],
			["SPONSOR_SHORT", 2],
			["STALE", 1],
		] as const) {
			const p = harness({ submitThrows: new BridgeFailure(code) })
			await p.preflight()
			await p.submit()
			await p.submit()
			expect(
				p.order.filter((g) => g === "preflight"),
				code,
			).toHaveLength(preflights)
		}
	})

	test("a short sponsor at the send, before the handoff, offers a new pre-check rather than a new proof", async () => {
		const h = harness({ submitThrows: new BridgeFailure("SPONSOR_SHORT") })
		await h.preflight()
		await h.submit()
		expect(h.machine().failure).toMatchObject({ code: "SPONSOR_SHORT", during: "prepared", offer: "prepare-again" })
	})

	test("a session closed during the proof reads as changed, a note reconciliation holds refuses a Submit, and a newer preflight does not stop a handoff", async () => {
		const closed = harness()
		closed.hold("prove")
		const run = closed.submit()
		await closed.reached("prove")
		Object.assign(closed.ctx, { owner: null })
		closed.open("prove")
		await run
		expect(closed.machine().failure).toMatchObject({ code: "CONTEXT_CHANGED" })

		const held = harness()
		held.holdNotes(new Set([NOTE.commitment]))
		await held.submit()
		expect(held.events.at(-1)).toEqual({ type: "refused", code: "IN_FLIGHT" })
		expect(held.session.prove).not.toHaveBeenCalled()

		const h = harness()
		const send = h.session.submit
		h.session.submit = vi.fn(async (...args: Parameters<Session["submit"]>) => {
			void h.preflight()
			return send(...args)
		})
		expect(await h.submit()).toEqual(MINED)
		expect(h.sent).toEqual(["eth_sendTransaction"])
	})

	test("a Submit reuses a preflight up to 9 minutes old and preflights again after that, or once a Submit handed it off", async () => {
		const h = harness()
		await h.preflight()
		h.timer.advance(PREFLIGHT_FRESH_MS)
		h.order.length = 0
		await h.submit({ ...INPUT, note: { ...NOTE, commitment: 8n } })
		expect(h.order).toEqual(["prove"])
		h.order.length = 0
		await h.submit()
		expect(h.order).toEqual(["preflight", "prove"])
		const stale = harness()
		await stale.preflight()
		stale.timer.advance(PREFLIGHT_FRESH_MS + 1)
		stale.order.length = 0
		await stale.submit()
		expect(stale.order).toEqual(["preflight", "prove"])
	})

	test("a Submit inside the 9 minutes reuses the preflight of its connection only, and never one a failed re-run replaced", async () => {
		const h = harness()
		h.timer.advance(PREFLIGHT_FRESH_MS)
		await h.preflight()
		h.timer.advance(8 * 60_000)
		h.order.length = 0
		await h.submit()
		expect(h.order).toEqual(["prove"])
		const reconnected = harness()
		await reconnected.preflight()
		reconnected.ctx.epoch = 2
		reconnected.order.length = 0
		await reconnected.submit()
		expect(reconnected.order).toEqual(["preflight", "prove"])
		const elsewhere = harness()
		const other = `0x${"2d".repeat(32)}` as AztecAddress
		elsewhere.ctx.aztecAccounts = [RECIPIENT, other]
		await elsewhere.preflight(other)
		elsewhere.order.length = 0
		await elsewhere.submit()
		expect(elsewhere.order).toEqual(["preflight", "prove"])
		const failed = harness()
		await failed.preflight()
		const ok = failed.session.preflight
		failed.session.preflight = async () => {
			throw new BridgeFailure("RPC_FAILED")
		}
		await failed.preflight()
		failed.session.preflight = ok
		failed.order.length = 0
		await failed.submit()
		expect(failed.order).toEqual(["preflight", "prove"])
	})

	test("a preflight whose connection or recipient changes before it answers fails as changed and leaves nothing to reuse", async () => {
		for (const change of ["aztec", "recipient"] as const) {
			const h = harness()
			h.hold("preflight")
			const run = h.preflight()
			await h.reached("preflight")
			CHANGES[change](h.ctx)
			h.open("preflight")
			await run
			expect(h.machine().failure?.code, change).toBe("CONTEXT_CHANGED")
			Object.assign(h.ctx, { epoch: 1, aztecAccounts: [RECIPIENT] })
			h.order.length = 0
			await h.submit()
			expect(h.order, change).toEqual(["preflight", "prove"])
		}
	})

	test("a preflight a newer flow replaced leaves its screen alone, whether it fails or the context changed", async () => {
		for (const fails of [true, false]) {
			const h = harness()
			let answer = () => {}
			const answered = new Promise<void>((r) => (answer = r))
			h.session.preflight = async () => {
				await answered
				if (fails) throw new BridgeFailure("RPC_FAILED")
			}
			const run = h.preflight()
			h.supersede()
			CHANGES.recipient(h.ctx)
			answer()
			await run
			expect(h.machine().failure).toBeNull()
		}
	})

	test("a Submit's own preflight skips the warm-up and paints two frames before it proves; a change between them proves nothing", async () => {
		const h = harness({ onFrame: () => {} })
		h.session.warmUp = vi.fn(async () => {})
		await h.submit()
		expect(h.order).toEqual(["preflight", "frame", "frame", "prove"])
		expect(h.session.warmUp).not.toHaveBeenCalled()
		expect(h.events.map((e) => e.type)).not.toContain("warming")
		for (const at of [1, 2]) {
			let n = 0
			const c = harness({
				onFrame: (ctx) => {
					if (++n === at) CHANGES.aztec(ctx)
				},
			})
			await c.submit()
			expect(c.session.prove, `frame ${at}`).not.toHaveBeenCalled()
			expect(c.machine().failure?.code).toBe("CONTEXT_CHANGED")
		}
	})

	// Fails if a preflight whose session call outlasts bridge-core's answer (the session pins the wallet after it) is
	// taken as younger than bridge-core's entry, so a Submit after proving meets PREFLIGHT_REQUIRED.
	test("a preflight's age counts from before the session's call, which pins the wallet after bridge-core answers", async () => {
		const h = harness()
		const answered = h.session.preflight
		h.session.preflight = async (r, e) => {
			await answered(r, e)
			h.timer.advance(2 * 60_000)
		}
		await h.preflight()
		h.timer.advance(PREFLIGHT_FRESH_MS - 60_000)
		h.order.length = 0
		await h.submit()
		expect(h.order).toEqual(["preflight", "prove"])
	})

	// Fails if the form names the recipient check while the proving files load, or the files before the check answers.
	test("the form's preflight checks the recipient, then loads the proving files, then is ready", async () => {
		const h = harness()
		h.hold("preflight")
		let loaded = () => {}
		h.session.warmUp = () => new Promise<void>((r) => (loaded = r))
		const run = h.preflight()
		await h.reached("preflight")
		expect([h.events.map((e) => e.type), h.machine().warming]).toEqual([["preflight"], false])
		h.open("preflight")
		await vi.waitFor(() => expect(h.machine().warming).toBe(true))
		expect(h.order).toEqual(["preflight"])
		expect([h.events.map((e) => e.type), h.machine().phase]).toEqual([["preflight", "warming"], "preflight"])
		loaded()
		await run
		expect([h.events.map((e) => e.type), h.machine().phase]).toEqual([["preflight", "warming", "preflighted"], "ready"])
	})

	/** The newer check, a minute younger than the one replaced, still binds a Submit near its end: the older would not. */
	const keepsNewerBinding = async (h: ReturnType<typeof harness>) => {
		expect([h.machine().phase, h.machine().warming]).toEqual(["ready", false])
		h.timer.advance(PREFLIGHT_FRESH_MS - 1)
		h.order.length = 0
		h.session.preflight = async () => {
			h.order.push("preflight")
		}
		await h.submit()
		expect(h.order).toEqual(["prove"])
	}

	// Fails if a recipient check the page replaced moves the screen of the check after it, or replaces its binding.
	test.each(["before", "after"] as const)(
		"a replaced recipient check that answers %s the next one leaves it its screen and binding",
		async (when) => {
			const h = harness()
			const answers: (() => void)[] = []
			h.session.preflight = () => new Promise<void>((r) => answers.push(r))
			const first = h.preflight()
			await vi.waitFor(() => expect(answers).toHaveLength(1))
			h.supersede()
			h.timer.advance(60_000)
			const second = h.preflight()
			await vi.waitFor(() => expect(answers).toHaveLength(2))
			const replaced = () => {
				answers[0]?.()
				return first
			}
			const next = () => {
				answers[1]?.()
				return second
			}
			if (when === "before") {
				await replaced()
				expect([h.machine().phase, h.machine().warming]).toEqual(["preflight", false])
				await next()
			} else {
				await next()
				await replaced()
			}
			await keepsNewerBinding(h)
		},
	)

	// Fails if a check stopped before it answers, with no run after it (the screen closed), still loads the proving files.
	test("a recipient check stopped before it answers never starts the proving files' load", async () => {
		const h = harness()
		h.hold("preflight")
		h.session.warmUp = vi.fn(async () => {})
		const run = h.preflight()
		await h.reached("preflight")
		h.supersede()
		h.open("preflight")
		await run
		expect(h.session.warmUp).not.toHaveBeenCalled()
	})

	test("a recipient check replaced during its warm-up leaves the next one its binding", async () => {
		const h = harness()
		let loaded = () => {}
		h.session.warmUp = () => new Promise<void>((r) => (loaded = r))
		const replaced = h.preflight()
		await vi.waitFor(() => expect(h.machine().warming).toBe(true))
		h.supersede()
		h.timer.advance(60_000)
		h.session.warmUp = async () => {}
		await h.preflight()
		loaded()
		await replaced
		await keepsNewerBinding(h)
	})

	// Fails if a Submit stopped during its journal read still preflights: that clears the binding a newer check set.
	test("a Submit replaced during its journal read leaves the newer check's binding", async () => {
		const h = harness()
		const other = `0x${"2d".repeat(32)}` as AztecAddress
		Object.assign(h.ctx, { aztecAccounts: [RECIPIENT, other] })
		let reading = false
		let read = () => {}
		h.session.records = () => {
			reading = true
			return new Promise((r) => (read = () => r([])))
		}
		const replaced = h.submit()
		await vi.waitFor(() => expect(reading).toBe(true))
		h.supersede()
		h.session.records = async () => []
		await h.preflight(other)
		read()
		await replaced
		h.order.length = 0
		await h.submit({ ...INPUT, recipient: other })
		expect(h.order).toEqual(["prove"])
	})

	test("a preflight's age counts from its answer, not from the warm-up after it", async () => {
		const h = harness()
		h.session.warmUp = async () => h.timer.advance(2 * 60_000)
		await h.preflight()
		h.timer.advance(PREFLIGHT_FRESH_MS - 60_000)
		h.order.length = 0
		await h.submit()
		expect(h.order).toEqual(["preflight", "prove"])
	})

	test("a Check again whose read fails keeps the UNCERTAIN stop and its offer, and notes the failed read", async () => {
		const h = harness({ submitThrows: new BridgeFailure("UNCERTAIN") })
		await h.submit()
		h.session.records = async () => {
			throw new BridgeFailure("RPC_FAILED")
		}
		await expect(h.check()).resolves.toBeNull()
		expect(h.machine().failure).toMatchObject({ code: "UNCERTAIN", offer: "send-again" })
		expect(h.machine().notices.at(-1)).toEqual({ kind: "refused", code: "RPC_FAILED" })
	})

	test("after UNCERTAIN a Submit without the override still reaches the session and the override is passed on; after IN_FLIGHT nothing is sent", async () => {
		const h = harness({ submitThrows: new BridgeFailure("UNCERTAIN") })
		await h.submit()
		expect(h.machine().failure).toMatchObject({ code: "UNCERTAIN", offer: "send-again" })
		await h.submit()
		await h.submit(INPUT, { acceptUncertain: true })
		expect(h.submitOpts).toEqual([undefined, undefined, { acceptUncertain: true }])

		const f = harness({ submitThrows: new BridgeFailure("IN_FLIGHT") })
		await f.submit()
		expect(f.machine().failure).toMatchObject({ code: "IN_FLIGHT", offer: "none" })
		await f.submit()
		await f.submit(INPUT, { acceptUncertain: true })
		expect(f.session.submit).toHaveBeenCalledTimes(1)
		expect(f.sent).toEqual([])

		// A transaction that went through holds its note the same way, and offers no new proof.
		const l1TxHash = `0x${"ef".repeat(32)}` as Hex
		const m = harness({ submitThrows: new BridgeFailure("MINED_UNREAD", { l1TxHash }) })
		await m.submit()
		expect(m.machine().failure).toMatchObject({ code: "MINED_UNREAD", offer: "none", l1TxHash })
		await m.submit()
		expect(m.session.submit).toHaveBeenCalledTimes(1)
	})

	test.each([
		["open, nothing on chain", "open", { code: "UNCERTAIN", offer: "send-again" }],
		["unreadable", "unread", { code: "UNCERTAIN", offer: "send-again" }],
		["cleared elsewhere, the note unspent", "cleared", { code: "UNCERTAIN", offer: "send-again" }],
		["closed by a revert", "reverted", { code: "REVERTED", offer: "prove-again" }],
		["read as gone through, unread", "mined", { code: "MINED_UNREAD", offer: "none", l1TxHash: `0x${"ef".repeat(32)}` }],
		["open, the bridge's event on chain", "seen", "mined"],
		["closed, the bridge claimed", "claimed", "claimed"],
	] as const)(
		"a Send again stopped before its handoff, its note's journal %s: the failure is a notice, and Check again's reading the stop",
		async (_name, journal, stop) => {
			const h = harness({ submitThrows: new BridgeFailure("SPONSOR_SHORT") })
			const base = { id: "r0", nullifier: NOTE.commitment + 1n, recipient: RECIPIENT, amount: 70n }
			const hash = `0x${"ef".repeat(32)}` as Hex
			const records: Record<typeof journal, BridgeRecordView[]> = {
				open: [{ ...base, step: "submitted" }],
				unread: [],
				cleared: [],
				reverted: [{ ...base, l1TxHash: hash, step: { error: "REVERTED" } }],
				mined: [{ ...base, l1TxHash: hash, step: { error: "MINED_UNREAD" } }],
				seen: [{ ...base, step: "submitted" }],
				claimed: [{ ...base, l1TxHash: hash, step: "claimed" }],
			}
			h.session.records = async () => {
				if (journal === "unread") throw new Error("socket closed")
				return records[journal]
			}
			if (journal === "seen") h.session.recover = async () => [{ ...base, step: "mined" }]
			const record = await h.submit(INPUT, { acceptUncertain: true })
			expect(h.machine().notices).toEqual([{ kind: "refused", code: "SPONSOR_SHORT" }])
			if (typeof stop === "string") expect([record?.step, h.machine().step]).toEqual([stop, stop])
			else expect(h.machine().failure).toMatchObject(stop)
		},
	)

	test("a Submit over a record read as gone through, unread, stops before proving with its hash, and holds the note", async () => {
		const h = harness()
		const l1TxHash = `0x${"ef".repeat(32)}` as Hex
		const unread: BridgeRecordView = { ...MINED, nullifier: NOTE.commitment + 1n, l1TxHash, step: { error: "MINED_UNREAD" } }
		h.session.records = vi.fn(async () => [unread])
		await h.submit()
		expect(h.machine().failure).toMatchObject({ code: "MINED_UNREAD", offer: "none", l1TxHash })
		expect(h.session.prove).not.toHaveBeenCalled()
		await h.submit()
		expect(h.machine().notices.at(-1)).toEqual({ kind: "refused", code: "MINED_UNREAD" })
		expect(h.session.records).toHaveBeenCalledTimes(1)
	})

	// Only UNCERTAIN is read again: there bridge-core's own journal check met an earlier attempt, whose amount and
	// account the reading puts on the stop, for its Send again.
	test.each([
		["IN_FLIGHT", 0],
		["CONSUMED_ELSEWHERE", 0],
		["UNCERTAIN", 1],
		["MINED_UNREAD", 0],
	] as const)(
		"a Send again bridge-core answers %s before its handoff keeps that answer about the earlier send as the stop, read %i times",
		async (code, reads) => {
			const h = harness({ submitThrows: new BridgeFailure(code) })
			h.session.records = vi.fn(async () => [])
			await h.submit(INPUT, { acceptUncertain: true })
			expect([h.machine().failure?.code, h.machine().notices]).toEqual([code, []])
			expect(h.session.records).toHaveBeenCalledTimes(reads)
		},
	)

	// Fails if a Send again the signer stopped loses the stop it was pressed from, whose news is that the earlier
	// transaction is as unconfirmed as it was, or if that stop's Send again shows while the page's verdict stands.
	test("a Send again the signer stopped before its handoff puts back the stop it was pressed from, its Send again withheld", async () => {
		const h = harness({ submitThrows: new BridgeFailure("SIGNER_UNTRUSTED") })
		h.session.records = vi.fn(async () => [])
		await h.submit(INPUT, { acceptUncertain: true })
		expect([h.machine().failure?.code, h.machine().failure?.offer]).toEqual(["UNCERTAIN", "send-again"])
		expect(bridgeView(h.machine(), FIXTURE_PAGE).log).toEqual([messageOf("SIGNER_UNTRUSTED")])
		expect(screenMode(h.machine(), {}, false, { kind: "untrusted", code: "SIGNER_UNTRUSTED" }).actions).toEqual(["check"])
		expect(screenMode(h.machine(), {}, false, null).actions).toEqual(["check", "send-again"])
	})

	test("a Send again stopped before its handoff shows the open send at once, and frees the note while the reading is out", async () => {
		const h = harness({ submitThrows: new BridgeFailure("SPONSOR_SHORT") })
		const open: BridgeRecordView = { id: "r0", nullifier: NOTE.commitment + 1n, recipient: RECIPIENT, amount: 70n, step: "submitted" }
		let reads = 0
		h.session.records = async () => (reads++ === 0 ? new Promise<never>(() => {}) : [open])
		void h.submit(INPUT, { acceptUncertain: true })
		await vi.waitFor(() => expect(h.machine().failure).toMatchObject({ code: "UNCERTAIN", offer: "send-again" }))
		expect(h.machine().notices).toEqual([{ kind: "refused", code: "SPONSOR_SHORT" }])
		h.session.l1TxState = async () => "pending"
		h.session.records = async () => [{ ...open, l1TxHash: `0x${"ef".repeat(32)}` as Hex }]
		await h.check()
		expect(h.machine().failure?.code).toBe("IN_FLIGHT")
	})

	test("a Send again stopped by a wallet change during its run brings the open send back; a plain Submit, a send past the handoff or a replaced screen does not", async () => {
		const open: BridgeRecordView = { id: "r0", nullifier: NOTE.commitment + 1n, recipient: RECIPIENT, amount: 70n, step: "submitted" }
		const h = harness({ onFrame: CHANGES.chain })
		h.session.records = vi.fn(async () => [open])
		await h.submit(INPUT, { acceptUncertain: true })
		expect([h.machine().failure?.code, h.machine().notices]).toEqual(["UNCERTAIN", [{ kind: "refused", code: "CONTEXT_CHANGED" }]])

		// A plain Submit keeps its own failure as the stop, even once the journal holds an open attempt.
		const plain = harness({ submitThrows: new BridgeFailure("SPONSOR_SHORT") })
		let reads = 0
		plain.session.records = async () => (reads++ === 0 ? [] : [open])
		await plain.submit()
		expect([plain.machine().failure?.code, plain.machine().notices]).toEqual(["SPONSOR_SHORT", []])

		const past = harness({ afterSend: new BridgeFailure("RPC_FAILED") })
		past.session.records = vi.fn(async () => [open])
		await past.submit(INPUT, { acceptUncertain: true })
		expect([past.machine().failure?.code, past.machine().notices]).toEqual(["RPC_FAILED", []])
		expect(past.session.records).not.toHaveBeenCalled()

		const r = harness({ submitThrows: new BridgeFailure("SPONSOR_SHORT") })
		r.session.records = vi.fn(async () => [open])
		r.hold("prove")
		const run = r.submit(INPUT, { acceptUncertain: true })
		await r.reached("prove")
		r.supersede()
		r.open("prove")
		await run
		expect(r.session.records).not.toHaveBeenCalled()
		expect(r.events.at(-1)).toEqual({ type: "reset" })
	})

	test("the reading after a stopped Send again is dropped once another Submit of the note has started", async () => {
		const h = harness({ submitThrows: new BridgeFailure("SPONSOR_SHORT") })
		const open: BridgeRecordView = { id: "r0", nullifier: NOTE.commitment + 1n, recipient: RECIPIENT, amount: 70n, step: "submitted" }
		let answer = (_r: BridgeRecordView[]) => {}
		h.session.records = () => new Promise((r) => (answer = r))
		const first = h.submit(INPUT, { acceptUncertain: true })
		await vi.waitFor(() => expect(h.machine().failure?.code).toBe("UNCERTAIN"))
		h.hold("prove")
		const second = h.submit(INPUT, { acceptUncertain: true })
		await h.reached("prove")
		answer([{ ...open, step: "mined" }])
		await first
		expect(h.machine().phase).toBe("proving")
		h.session.records = async () => []
		h.open("prove")
		await second
	})

	test("the reading after a stopped Send again is dropped once Check again has started, so it never replaces a newer answer", async () => {
		const h = harness({ submitThrows: new BridgeFailure("SPONSOR_SHORT") })
		const open: BridgeRecordView = { id: "r0", nullifier: NOTE.commitment + 1n, recipient: RECIPIENT, amount: 70n, step: "submitted" }
		let answer = (_r: BridgeRecordView[]) => {}
		h.session.records = () => new Promise((r) => (answer = r))
		const run = h.submit(INPUT, { acceptUncertain: true })
		await vi.waitFor(() => expect(h.machine().failure?.code).toBe("UNCERTAIN"))
		const late = answer
		h.session.l1TxState = async () => "pending"
		h.session.records = async () => [{ ...open, l1TxHash: `0x${"ef".repeat(32)}` as Hex }]
		await h.check()
		expect(h.machine().failure?.code).toBe("IN_FLIGHT")
		late([open])
		expect(await run).toBeNull()
		expect(h.machine().failure?.code).toBe("IN_FLIGHT")
	})

	test("an older Check again answering after a later one leaves the later answer", async () => {
		const h = harness()
		const open: BridgeRecordView = { id: "r0", nullifier: NOTE.commitment + 1n, recipient: RECIPIENT, amount: 70n, step: "submitted" }
		let answer = (_r: BridgeRecordView[]) => {}
		let asked = false
		h.session.records = () =>
			new Promise((r) => {
				answer = r
				asked = true
			})
		const first = h.check()
		await vi.waitFor(() => expect(asked).toBe(true))
		const late = answer
		h.session.l1TxState = async () => "pending"
		h.session.records = async () => [{ ...open, l1TxHash: `0x${"ef".repeat(32)}` as Hex }]
		await h.check()
		expect(h.machine().failure?.code).toBe("IN_FLIGHT")
		late([open])
		expect(await first).toBeNull()
		expect(h.machine().failure?.code).toBe("IN_FLIGHT")
	})

	test("a replaced screen's Send again reaching its handoff late spends its own preflight, never the newer screen's", async () => {
		const h = harness()
		await h.preflight()
		let atSend = () => {}
		const reachedSend = new Promise<void>((r) => (atSend = r))
		let release = () => {}
		h.session.submit = vi.fn(async (_p, _a, on) => {
			await new Promise<void>((r) => {
				release = r
				atSend()
			})
			on.handoff()
			throw new Error("unreachable")
		})
		const stale = h.submit(INPUT, { acceptUncertain: true })
		await reachedSend
		h.supersede()
		await h.preflight()
		release()
		await stale
		h.order.length = 0
		h.session.submit = vi.fn(async () => MINED)
		await h.submit(INPUT, { acceptUncertain: true })
		expect(h.order[0]).toBe("prove")
	})

	test("a Send again refused at its handoff spends the preflight, so the next one renews it before proving", async () => {
		const h = harness()
		await h.preflight()
		h.session.submit = vi.fn(async (_p, a, on) => {
			Object.assign(h.ctx, { chainId: 1 })
			on.handoff()
			throw new Error("unreachable")
		})
		await h.submit(INPUT, { acceptUncertain: true })
		Object.assign(h.ctx, { chainId: 31337 })
		h.order.length = 0
		h.session.submit = vi.fn(async () => MINED)
		await h.submit(INPUT, { acceptUncertain: true })
		expect(h.order.slice(0, 2)).toEqual(["preflight", "prove"])
	})

	test.each([
		["no hash the chain knows", {}, "UNCERTAIN"],
		["a hash pending at the RPC", { tx: "pending" }, "IN_FLIGHT"],
		["its note spent by another transaction", { spent: true }, "CONSUMED_ELSEWHERE"],
		["its own hash mined and its note spent, the event not read yet", { tx: "mined", spent: true }, "IN_FLIGHT"],
		// Fails if a note read spent while our own hash is still pending is taken as spent elsewhere: one backend can
		// show our own spend while another still says pending.
		["its own hash pending at the RPC and its note spent", { tx: "pending", spent: true }, "IN_FLIGHT"],
		// Fails if a note the pool shows neither unspent nor spent is taken as spent elsewhere, or as unspent.
		["no hash the chain knows and its note exiting", { note: "exiting" }, "NOTE_UNREAD"],
		["no hash the chain knows and its note missing from the reading", { note: "missing" }, "NOTE_UNREAD"],
		["its own hash pending at the RPC and its note exiting", { tx: "pending", note: "exiting" }, "IN_FLIGHT"],
		["the bridge's event on chain", { seen: true }, null],
	] as const)("an open record with %s answers a Submit without the override, before any proof", async (_name, o, code) => {
		const h = harness()
		const open: BridgeRecordView = {
			id: "r0",
			nullifier: NOTE.commitment + 1n,
			recipient: RECIPIENT,
			amount: 70n,
			step: "submitted",
			...("tx" in o ? { l1TxHash: `0x${"ef".repeat(32)}` as Hex } : {}),
		}
		h.session.records = async () => [open]
		h.session.l1TxState = async () => ("tx" in o ? o.tx : "unknown")
		h.session.recover = async () => ("seen" in o ? [{ ...open, step: "mined" }] : [])
		if ("spent" in o) h.session.notes = async () => [{ ...NOTE, status: "spent" }]
		if ("note" in o) h.session.notes = async () => (o.note === "missing" ? [] : [{ ...NOTE, status: o.note }])
		const record = await h.submit()
		expect(h.session.prove).not.toHaveBeenCalled()
		if (code === null) expect([record?.step, h.machine().step]).toEqual(["mined", "mined"])
		else expect([h.machine().failure?.code, record]).toEqual([code, null])
	})

	test.each([
		["its last attempt reverted and none open", { reverted: true }, "REVERTED"],
		// Fails if a reverted record speaks for its note after the same reading shows that note spent.
		["its last attempt reverted and its note spent since", { reverted: true, note: "spent" }, "CONSUMED_ELSEWHERE"],
		["its last attempt reverted and its note exited since", { reverted: true, note: "exited" }, "CONSUMED_ELSEWHERE"],
		// Fails if a note read exiting, or missing from the reading, closes for good as spent elsewhere, or reads as a
		// revert that left it unspent: the pool shows it neither way.
		["its last attempt reverted and its note exiting", { reverted: true, note: "exiting" }, "NOTE_UNREAD"],
		["its last attempt reverted and its note missing from the reading", { reverted: true, note: "missing" }, "NOTE_UNREAD"],
		["no record left and its note unspent", {}, "UNCERTAIN"],
		["no record left and its note spent", { note: "spent" }, "CONSUMED_ELSEWHERE"],
		["no record left and its note exiting", { note: "exiting" }, "NOTE_UNREAD"],
		["no record left and its note missing from the reading", { note: "missing" }, "NOTE_UNREAD"],
		["no record left and the bridge's event for the recipient", { seen: true }, null],
	] as const)("Check again with %s shows that and never proves or submits", async (_name, o, code) => {
		const h = harness()
		const base = { id: "r0", nullifier: NOTE.commitment + 1n, recipient: RECIPIENT, amount: 70n }
		const hash = `0x${"ef".repeat(32)}` as Hex
		if ("reverted" in o) h.session.records = async () => [{ ...base, l1TxHash: hash, step: { error: "REVERTED" } }]
		if ("seen" in o) h.session.recover = async () => [{ ...base, l1TxHash: hash, step: "mined" }]
		if ("note" in o) h.session.notes = async () => (o.note === "missing" ? [] : [{ ...NOTE, status: o.note }])
		const record = await h.check()
		expect(h.session.prove).not.toHaveBeenCalled()
		expect(h.session.submit).not.toHaveBeenCalled()
		expect(h.sent).toEqual([])
		if (code === null) expect([record?.step, h.machine().step]).toEqual(["mined", "mined"])
		else expect(h.machine().failure?.code).toBe(code)
	})

	// Fails if a note the pool shows neither unspent nor spent closes for the session, or offers more than Check again:
	// the next reading that shows it unspent lets a Submit through.
	test("Check again on a note read neither unspent nor spent offers Check again only and closes nothing", async () => {
		const h = harness()
		h.session.notes = async () => [{ ...NOTE, status: "exiting" }]
		await h.check()
		expect([h.machine().failure?.code, h.machine().failure?.offer]).toEqual(["NOTE_UNREAD", "check"])
		h.session.notes = async () => [NOTE]
		h.supersede()
		await h.submit()
		expect(h.session.prove).toHaveBeenCalled()
		expect([h.machine().failure, h.sent.length]).toEqual([null, 1])
	})

	test("a Check again answer that lands after a Submit started is dropped whole: no screen change, nothing remembered", async () => {
		const h = harness()
		let release = () => {}
		const held = new Promise<void>((r) => (release = r))
		const pending = { id: "r0", nullifier: NOTE.commitment + 1n, recipient: RECIPIENT, amount: 70n, step: "submitted" as const }
		h.session.records = async () => {
			await held
			return [{ ...pending, l1TxHash: `0x${"ef".repeat(32)}` as Hex }]
		}
		h.session.l1TxState = async () => "pending"
		const checking = h.check()
		await h.submit(INPUT, { acceptUncertain: true })
		expect(h.machine().step).toBe("mined")
		release()
		await expect(checking).resolves.toBeNull()
		expect([h.machine().step, h.machine().failure]).toEqual(["mined", null])
		// Had the stale answer been remembered, the note would refuse this as IN_FLIGHT.
		await h.submit(INPUT, { acceptUncertain: true })
		expect(h.session.submit).toHaveBeenCalledTimes(2)
	})

	test("Check again does nothing while a Submit holds the note, refuses an invalid recipient, and notes a failed read unless replaced", async () => {
		const h = harness()
		h.hold("prove")
		const run = h.submit()
		await h.reached("prove")
		const before = h.events.length
		await expect(h.check()).resolves.toBeNull()
		expect(h.events).toHaveLength(before)
		h.open("prove")
		await run
		await h.check("0x12")
		expect(h.machine().notices.at(-1)).toEqual({ kind: "refused", code: "RECIPIENT_INVALID" })
		for (const [err, code] of [
			[new BridgeFailure("RPC_INCONSISTENT"), "RPC_INCONSISTENT"],
			[new Error("socket closed"), "RPC_FAILED"],
		] as const) {
			h.session.records = async () => {
				throw err
			}
			await expect(h.check()).resolves.toBeNull()
			expect([h.machine().notices.at(-1), h.machine().step, h.machine().failure]).toEqual([{ kind: "refused", code }, "mined", null])
		}
		let fail = () => {}
		const failing = new Promise<void>((r) => (fail = r))
		h.session.records = async () => {
			await failing
			throw new Error("late")
		}
		const late = h.check()
		h.supersede()
		fail()
		await late
		expect(h.events.at(-1)).toEqual({ type: "reset" })
	})

	test("a wallet rejection on claim returns to claimable", async () => {
		const h = harness({
			claim: async () => {
				throw new ProviderError(4001, "User rejected the request.")
			},
		})
		h.atClaimable()
		await h.claim()
		expect([h.machine().step, h.machine().phase]).toEqual(["claimable", "ready"])
		expect(h.machine().failure).toBeNull()
	})

	test.each([
		["dropped claim", async (): Promise<Sent> => ({ txHash: "0xdd", status: "dropped" }), "0xdd"],
		[
			"claim unanswered after the handoff",
			async (): Promise<Sent> => {
				throw new Error("receipt lookup failed")
			},
			null,
		],
		["claim unconfirmed with no hash", async (): Promise<Sent> => ({ status: "unconfirmed" }), null],
	] as const)("a %s stays pending and is never sent again", async (_name, claim, txHash) => {
		const h = harness({ claim })
		h.atClaimable()
		await h.claim()
		expect([h.machine().step, h.machine().phase, h.machine().claimTx]).toEqual(["claiming", "pending", txHash])
		await h.claim()
		expect(h.session.claim).toHaveBeenCalledTimes(1)
	})

	test.each([
		["a closed session", (c: LiveContext) => Object.assign(c, { owner: null }), "SESSION_CLOSED"],
		["another chain", CHANGES.chain, "CHAIN_MISMATCH"],
		["a recipient outside the wallet", CHANGES.recipient, "RECIPIENT_NOT_IN_WALLET"],
		["no Aztec connection", (c: LiveContext) => Object.assign(c, { epoch: null }), "RECIPIENT_NOT_IN_WALLET"],
	] as const)("a claim from %s is refused before the wallet is asked", async (_name, arrange, code) => {
		const h = harness()
		h.atClaimable()
		arrange(h.ctx)
		await h.claim()
		expect(h.session.claim).not.toHaveBeenCalled()
		expect(h.machine().notices.at(-1)).toEqual({ kind: "refused", code })
	})

	test("a second claim while the first is out is ignored", async () => {
		const h = harness()
		h.atClaimable()
		h.hold("claim")
		const first = h.claim()
		await h.reached("claim")
		await h.claim()
		h.open("claim")
		await first
		expect(h.session.claim).toHaveBeenCalledTimes(1)
	})

	test("a claim that fails before its handoff, or reverts, shows why and leaves the record claimable again", async () => {
		const failure = async (err: unknown) => {
			const h = harness()
			h.session.claim = vi.fn(() => Promise.reject(err))
			h.atClaimable()
			await h.claim()
			const shown = h.machine().failure
			await h.claim()
			expect(h.session.claim).toHaveBeenCalledTimes(2)
			return shown
		}
		expect(await failure(new ProviderError(4001, "User rejected the request."))).toBeNull()
		expect(await failure(new BridgeFailure("SPONSOR_SHORT"))).toMatchObject({ code: "SPONSOR_SHORT", offer: "claim" })
		expect(await failure(new Error("simulation failed"))).toMatchObject({ code: "CLAIM_FAILED", offer: "claim" })
		for (const reason of ["assertion failed", undefined]) {
			const h = harness({ claim: async () => ({ txHash: "0xcc", status: "reverted", block: 9, ...(reason ? { reason } : {}) }) })
			h.atClaimable()
			await h.claim()
			expect(h.machine().failure).toStrictEqual({
				code: "CLAIM_REVERTED",
				during: "claiming",
				offer: "claim",
				...(reason ? { reason } : {}),
			})
		}
	})

	// Fails if a single claim the reads refuse before the wallet keeps offering Claim, which every press refuses again:
	// its own claim, read claimed, ends it, as a batch chunk's does; any other refusal is a read-only stop.
	test.each([
		["names its own claim", ["r1"], ["claimed", "done", undefined]],
		["names another record's claim", ["r2"], [{ error: "NOT_CLAIMABLE" }, "failed", "check"]],
		["names no claim", [], [{ error: "NOT_CLAIMABLE" }, "failed", "check"]],
	] as const)("a single claim the reads refuse before the wallet, which %s, offers no Claim again", async (_name, claimed, after) => {
		const h = harness()
		h.session.claim = vi.fn(() => Promise.reject(new BridgeFailure("NOT_CLAIMABLE", { claimed })))
		h.atClaimable()
		await h.claim()
		const m = h.machine()
		expect([m.step, m.phase, m.failure?.offer]).toEqual(after)
		expect(h.sent).toEqual([])
	})

	// Fails if a single claim whose check read its own claim stops on the context that changed meanwhile: that read
	// deleted the claimed record, so no later read shows the claim, and the stop would offer Claim of a claimed bridge.
	test("a single claim that read its own claim before the wallet ends it though the context changed meanwhile", async () => {
		const h = harness()
		h.session.claim = vi.fn(() => {
			CHANGES.aztec(h.ctx)
			return Promise.reject(new BridgeFailure("NOT_CLAIMABLE", { claimed: ["r1"] }))
		})
		h.atClaimable()
		await h.claim()
		expect([h.machine().step, h.machine().phase, h.machine().failure]).toEqual(["claimed", "done", null])
		expect(h.sent).toEqual([])
	})

	// Fails if Check again after a refused claim puts the bridge back at a stage no read showed: a claimable record skips
	// the wait and offers Claim, which reads that show it mined refuse again; a mined one waits where a read shows Claim.
	test.each([
		["recover lists it mined", [], "mined", ["mined", "waiting"]],
		["recover lists it claimable", [], "claimable", ["claimable", "ready"]],
		["the journal reads it claimable", [CLAIMABLE], "mined", ["claimable", "ready"]],
	] as const)(
		"Check again after a refused claim puts the bridge back at the stage read when %s",
		async (_name, journal, listed, after) => {
			const h = harness()
			h.session.claim = vi.fn(() => Promise.reject(new BridgeFailure("NOT_CLAIMABLE", { claimed: [] })))
			h.atClaimable()
			await h.claim()
			const shown = h.machine().record as BridgeRecordView
			expect([shown.step, h.machine().failure?.offer]).toEqual(["claimable", "check"])
			h.session.records = async () => [...journal]
			h.session.recover = async () => [{ ...shown, step: listed }]
			await h.checkShown(shown)
			expect([h.machine().step, h.machine().phase]).toEqual(after)
		},
	)

	test("a send whose wallet request is still out when the session changes blocks its note under the next one until it settles", async () => {
		const h = harness()
		h.hold("wallet")
		const first = h.submit()
		await h.reached("wallet")
		h.newSession()
		const second = h.submit(INPUT, { acceptUncertain: true })
		await new Promise((r) => setTimeout(r, 0))
		expect(h.sent).toEqual(["eth_sendTransaction"])
		h.open("wallet")
		await Promise.all([first, second])
		await h.submit(INPUT, { acceptUncertain: true })
		expect(h.sent).toEqual(["eth_sendTransaction", "eth_sendTransaction"])
	})

	// Fails if a record opened from the list leaves the screen on the hash before it, or none: a submitted record with
	// its hash would say the wallet still has the bridge.
	test("a record opened from the list puts its own transaction on the screen, and none when it has none", async () => {
		const h = harness()
		h.session.waitClaimable = () => new Promise(() => {})
		const [a, b] = [`0x${"aa".repeat(32)}`, `0x${"bb".repeat(32)}`] as const
		void h.resume({ ...MINED, id: "a", step: "submitted", l1TxHash: a })
		expect([h.machine().l1TxHash, awaitsWallet(h.machine())]).toEqual([a, false])
		void h.resume({ ...MINED, id: "b", step: "submitted", l1TxHash: b })
		expect(h.machine().l1TxHash).toBe(b)
		void h.resume({ ...MINED, id: "c", step: "submitted" })
		expect(h.machine().l1TxHash).toBeNull()
	})

	test("follows a mined or submitted record to claimable, shows why it cannot, and leaves a replaced screen alone", async () => {
		const h = harness()
		h.session.waitClaimable = vi.fn(async () => {})
		await h.follow(CLAIMABLE)
		expect(h.session.waitClaimable).not.toHaveBeenCalled()
		for (const step of ["mined", "submitted"] as const) await h.follow({ ...MINED, step })
		expect(h.events.filter((e) => e.type === "claimable")).toHaveLength(2)
		// The bridge went out before the wait: no stop of it offers a resend, a failed read says it is unread, any other
		// answer keeps its cause, and each stands at the record's own step.
		const sent = { l1TxHash: `0x${"ab".repeat(32)}` as Hex }
		for (const [err, code, step] of [
			[new BridgeFailure("RPC_INCONSISTENT"), "CLAIMABLE_UNREAD", "mined"],
			[new BridgeFailure("RPC_FAILED"), "CLAIMABLE_UNREAD", "submitted"],
			[new Error("socket closed"), "CLAIMABLE_UNREAD", "mined"],
			[new BridgeFailure("NOT_CLAIMABLE"), "CLAIMABLE_UNREAD", "mined"],
			[new BridgeFailure("DEPLOYMENT_MISMATCH"), "DEPLOYMENT_MISMATCH", "mined"],
			[new BridgeFailure("CHAIN_MISMATCH"), "CHAIN_MISMATCH", "submitted"],
			// No receipt found for a sent transaction, as while it waits to be mined: unread, and never "cannot be claimed".
			[new BridgeFailure("NOT_CLAIMABLE"), "CLAIMABLE_UNREAD", "submitted"],
			[new BridgeFailure("CONSUMED_ELSEWHERE"), "CONSUMED_ELSEWHERE", "submitted"],
		] as const) {
			h.session.waitClaimable = async () => {
				throw err
			}
			// As Open of a listed bridge: the screen's transaction is the record's, so Submitted stays done.
			await h.resume({ ...MINED, ...sent, step })
			expect(h.machine().failure).toStrictEqual({ code, during: step, offer: "check", afterSend: true })
			expect(bridgeView(h.machine(), FIXTURE_PAGE).steps.find((s) => s.key === "submitted")?.status).toBe("done")
		}
		// A submitted record with no hash does not show its send: its stop says it may be out, and only reads again.
		h.session.waitClaimable = async () => {
			throw new BridgeFailure("RPC_FAILED")
		}
		await h.follow({ ...MINED, step: "submitted" })
		expect(h.machine().failure).toMatchObject({ code: "UNCERTAIN", during: "submitted", offer: "check" })
		expect(h.machine().failure?.afterSend).toBeUndefined()
		let ready = () => {}
		const claimable = new Promise<void>((r) => (ready = r))
		h.session.waitClaimable = () => claimable
		const following = h.follow(MINED)
		h.supersede()
		ready()
		await following
		expect(h.events.at(-1)).toEqual({ type: "reset" })
		const pending = harness({ claim: async (): Promise<Sent> => ({ txHash: "0xdd", status: "dropped" }) })
		pending.atClaimable()
		await pending.claim()
		const seen = pending.events.length
		await pending.follow(CLAIMABLE, AbortSignal.abort())
		expect(pending.events).toHaveLength(seen)
	})

	test("a claim left pending when the session changes reopens as pending and is never sent again", async () => {
		const h = harness({ claim: async (): Promise<Sent> => ({ txHash: "0xdd", status: "dropped" }) })
		h.atClaimable()
		await h.claim()
		h.newSession()
		h.atClaimable()
		await h.follow(CLAIMABLE)
		expect([h.machine().phase, h.machine().claimTx]).toEqual(["pending", "0xdd"])
		await h.claim()
		expect(h.session.claim).toHaveBeenCalledTimes(1)
	})

	// Fails if a claim left pending holds its record under another message read since, as after a reorganisation
	// included the bridge again at another leaf, showing that claim's hash; or if one it may be, under its own message
	// from either transaction (a replacement at the same leaf carries the same message, which one claim consumes) or
	// under a receipt the page did not know at either end, is sent again.
	const message = (tx: string, key = tx) =>
		({ l1TxHash: `0x${tx.repeat(32)}`, messageKey: `0x${key.repeat(32)}` }) as BridgeRecordView["receipt"]
	test.each([
		["its own receipt", message("a1"), message("a1"), true],
		["its message from a replacement transaction", message("a1"), message("b1", "a1"), true],
		["another message, read since", message("a1"), message("a2"), false],
		["no receipt shown, so any", undefined, message("a2"), true],
		["a receipt, read since without one", message("a1"), undefined, true],
	] as const)("a claim left pending under %s holds the record, or not", async (_name, claimed, read, held) => {
		const under = (receipt: BridgeRecordView["receipt"]): BridgeRecordView => ({
			...CLAIMABLE,
			step: "mined",
			...(receipt ? { receipt } : {}),
		})
		const h = harness({ claim: async (): Promise<Sent> => ({ txHash: "0xdd", status: "dropped" }) })
		h.atClaimable()
		await h.claim(under(claimed))
		h.supersede()
		await h.resume(under(read))
		// What the screen shows, not only what was dispatched: a record still mined, its claim pending.
		const m = h.machine()
		expect([m.step, m.phase, m.claimTx]).toEqual(held ? ["claiming", "pending", "0xdd"] : ["claimable", "ready", null])
		h.atClaimable()
		await h.claim(under(read))
		expect(h.session.claim).toHaveBeenCalledTimes(held ? 1 : 2)
	})

	// Fails if a claim wait that fails on a verified bridge (a node down, an inconsistent read, no code at all) offers a
	// send (Prove again resends the note that bridged) or nothing at all; its one way on is Check again, which waits again.
	test.each([
		["a node down", new BridgeFailure("RPC_FAILED"), "CLAIMABLE_UNREAD"],
		["an inconsistent read", new BridgeFailure("RPC_INCONSISTENT"), "CLAIMABLE_UNREAD"],
		["no code", new Error("node down"), "CLAIMABLE_UNREAD"],
	] as const)("a claim wait that fails with %s offers Check again, a read, and never a send", async (_name, err, code) => {
		const h = harness()
		h.session.waitClaimable = async () => {
			throw err
		}
		await h.resume(MINED)
		const m = h.machine()
		expect([m.failure?.code, m.failure?.during, m.failure?.offer]).toEqual([code, "mined", "check"])
		expect(screenMode(m, { main: true }, false, null)).toEqual({ mode: "frozen", view: "flight", actions: ["check"] })
		for (const e of [{ type: "submit", attempt: {} }, { type: "preflight" }] as BridgeEvent[]) expect(bridgeReducer(m, e)).toBe(m)
		// Its Check again's own read fails: the stop and its one action stay, the failure as a notice, never Prove again.
		h.session.records = async () => {
			throw new BridgeFailure("RPC_FAILED")
		}
		await h.check()
		expect([h.machine().failure, h.machine().notices.at(-1)]).toEqual([m.failure, { kind: "refused", code: "RPC_FAILED" }])
		h.session.waitClaimable = async () => {}
		await h.resume(m.record as BridgeRecordView)
		expect([h.machine().step, h.machine().phase]).toEqual(["claimable", "ready"])
	})

	// Fails if Check again on a verified bridge's stop takes a reading that does not prove the bridge's fate for its
	// fate (an earlier attempt's revert would offer Prove again of the note that bridged, a journal cleared with recover
	// behind Send again or a closed note, another message's claim a claimed screen), or waits on the bridge again, where
	// its inclusion alone would offer Claim, without the reads showing it unclaimed under its receipt (claimable in the
	// journal, or listed by recover), as a claim requires. Otherwise it keeps a read-only stop; its own claim ends it.
	const shown: BridgeRecordView = { ...MINED, id: "r8", nullifier: 8n, receipt: message("a1") }
	const earlier: BridgeRecordView = {
		...shown,
		id: "r0",
		receipt: undefined,
		l1TxHash: `0x${"e0".repeat(32)}`,
		step: { error: "REVERTED" },
	}
	const BACK = ["mined", "waiting", undefined]
	const STOP = [{ error: "NOT_CLAIMABLE" }, "failed", "check"]
	const CLAIMED = ["claimed", "done", undefined]
	const claimedBy = (receipt: BridgeRecordView["receipt"]): BridgeRecordView => ({ ...shown, step: "claimed", receipt })
	test.each([
		["an earlier attempt's revert, recover listing the bridge", [earlier], "approved", true, BACK],
		["an earlier attempt's revert, recover behind", [earlier], "approved", false, STOP],
		["a cleared journal, recover behind, the note unspent", [], "approved", false, STOP],
		["a cleared journal, recover behind, the note spent", [], "spent", false, STOP],
		["another message's claim, recover still listing the bridge", [claimedBy(message("a2"))], "spent", true, STOP],
		["its own claim, from a replacement transaction", [claimedBy(message("b1", "a1"))], "spent", false, CLAIMED],
	] as const)(
		"Check again on a verified bridge's stop, reading %s, moves it only on its own fate",
		async (_name, journal, status, listed, after) => {
			const h = harness()
			h.session.waitClaimable = async () => {
				throw new BridgeFailure("RPC_FAILED")
			}
			await h.resume(shown)
			expect(h.machine().failure?.offer).toBe("check")
			h.session.records = async () => [...journal]
			h.session.recover = async () => (listed ? [{ ...shown, step: "mined" as const }] : [])
			h.session.notes = async () => [{ ...NOTE, status }]
			await h.check(RECIPIENT, shown)
			const m = h.machine()
			expect([m.step, m.phase, m.failure?.offer]).toEqual(after)
			expect(h.session.prove).not.toHaveBeenCalled()
			expect(h.session.submit).not.toHaveBeenCalled()
		},
	)

	// Fails if Check again on a verified bridge with no note on screen waits on it again without the reads showing it
	// unclaimed, or keeps a stop once they show its own claim.
	test.each([
		["recover listing it", [], true, BACK],
		["recover behind", [], false, STOP],
		["its own claim", [claimedBy(message("b1", "a1"))], false, CLAIMED],
		["another message's claim", [claimedBy(message("a2"))], true, STOP],
	] as const)(
		"Check again on a verified bridge with no note on screen, reading %s, waits on it only once it stands unclaimed",
		async (_name, journal, listed, after) => {
			const h = harness()
			h.session.waitClaimable = async () => {
				throw new BridgeFailure("RPC_FAILED")
			}
			await h.resume(shown)
			h.session.records = async () => [...journal]
			h.session.recover = async () => (listed ? [{ ...shown, step: "mined" as const }] : [])
			await h.checkShown(shown)
			const m = h.machine()
			expect([m.step, m.phase, m.failure?.offer]).toEqual(after)
		},
	)

	test("a failed read on a verified bridge's stop leaves a read-only stop naming it", async () => {
		const h = harness()
		h.session.waitClaimable = async () => {
			throw new BridgeFailure("RPC_FAILED")
		}
		await h.resume(shown)
		h.session.recover = async () => {
			throw new BridgeFailure("RPC_INCONSISTENT")
		}
		h.session.records = async () => [earlier]
		await h.check(RECIPIENT, shown)
		const f = h.machine().failure
		expect([f?.code, f?.during, f?.offer, f?.afterSend]).toEqual(["CLAIMABLE_UNREAD", "mined", "check", true])
	})

	// Fails if a verified bridge's stop, on a record read submitted and not yet mined, says it was mined: its caption
	// would say the note left the pool and its stepper mark Mined done. It names the record's own stage, and offers only
	// Check again, whether its read failed or did not show the bridge unclaimed.
	test.each([
		["Check again's read fails, with its note on screen", "note"],
		["the reads do not show it unclaimed, with no note on screen", "shown"],
	] as const)("a stop on a verified bridge read submitted names that stage when %s", async (_name, way) => {
		const sent: BridgeRecordView = { ...shown, step: "submitted", l1TxHash: `0x${"5e".repeat(32)}` }
		const h = harness()
		h.session.waitClaimable = async () => {
			throw new BridgeFailure("RPC_FAILED")
		}
		await h.resume(sent)
		if (way === "note") {
			h.session.records = async () => {
				throw new BridgeFailure("RPC_FAILED")
			}
		}
		// Check again on the stop it leaves, which stands at submitted, keeps that stage.
		for (let press = 0; press < 2; press++) {
			if (way === "note") await h.check(RECIPIENT, h.machine().record as BridgeRecordView)
			else await h.checkShown(h.machine().record as BridgeRecordView)
			const f = h.machine().failure
			expect([f?.during, f?.offer]).toEqual(["submitted", "check"])
		}
	})

	// Fails if a verified bridge's read-only stop, on a record read submitted with no hash, says the bridge was sent:
	// nothing shows its transaction went out, so it stops as UNCERTAIN, as `follow`'s does, offering only Check again.
	test.each(["note", "shown"] as const)("a stop on a verified bridge read submitted with no hash may be out (%s)", async (way) => {
		const unhashed: BridgeRecordView = { ...shown, step: "submitted", receipt: undefined }
		const h = harness()
		h.session.waitClaimable = async () => {
			throw new BridgeFailure("RPC_FAILED")
		}
		await h.resume(unhashed)
		if (way === "note") {
			h.session.records = async () => {
				throw new BridgeFailure("RPC_FAILED")
			}
			await h.check(RECIPIENT, unhashed)
		} else await h.checkShown(unhashed)
		const f = h.machine().failure
		expect([f?.code, f?.during, f?.offer, f?.afterSend]).toEqual(["UNCERTAIN", "submitted", "check", undefined])
	})

	// Fails if Check again forgets a claim its first reading saw: the journal deletes a claimed record on the read that
	// sees it, so a later read finds none, and a lagging recover listing would put a bridge claimed elsewhere back.
	test("Check again keeps the stop when its first reading saw another message's claim, which the journal then dropped", async () => {
		const h = harness()
		h.session.waitClaimable = async () => {
			throw new BridgeFailure("RPC_FAILED")
		}
		await h.resume(shown)
		let journal: BridgeRecordView[] = [claimedBy(message("a2"))]
		h.session.records = async () => {
			const read = journal
			journal = journal.filter((v) => v.step !== "claimed")
			return read
		}
		h.session.recover = async () => [{ ...shown, step: "mined" as const }]
		h.session.notes = async () => [{ ...NOTE, status: "spent" }]
		await h.check(RECIPIENT, shown)
		expect([h.machine().step, h.machine().phase, h.machine().failure?.offer]).toEqual(STOP)
	})

	// Fails if a failed journal read counts as an empty journal while recover lists the bridge: the journal's reading of
	// its claim outranks a recover listing, which can lag behind the claim, so the stop stays, as the wait's own for a
	// failed read.
	test("Check again keeps a verified bridge's stop when its journal read fails and recover lists it", async () => {
		const h = harness()
		h.session.waitClaimable = async () => {
			throw new BridgeFailure("RPC_FAILED")
		}
		await h.resume(shown)
		h.session.records = async () => {
			throw new BridgeFailure("RPC_INCONSISTENT")
		}
		h.session.recover = async () => [{ ...shown, step: "mined" as const }]
		await h.checkShown(shown)
		const f = h.machine().failure
		expect([h.machine().phase, f?.code, f?.offer]).toEqual(["failed", "CLAIMABLE_UNREAD", "check"])
	})

	// Fails if a failed recover read hides the journal's reading of the bridge's own claim.
	test("Check again ends a verified bridge on its own claim in the journal while recover fails", async () => {
		const h = harness()
		h.session.waitClaimable = async () => {
			throw new BridgeFailure("RPC_FAILED")
		}
		await h.resume(shown)
		h.session.records = async () => [claimedBy(message("b1", "a1"))]
		h.session.recover = async () => {
			throw new BridgeFailure("RPC_INCONSISTENT")
		}
		await h.checkShown(shown)
		expect([h.machine().step, h.machine().phase, h.machine().failure?.offer]).toEqual(CLAIMED)
	})

	// Fails if a bridge shown without a receipt is put back on an unclaimed reading of another amount or recipient,
	// which is another attempt's record under its id.
	test.each([
		["another amount", { amount: 71n }],
		["another recipient", { recipient: `0x${"2d".repeat(32)}` as AztecAddress }],
	])("Check again on a bridge shown without a receipt keeps its stop on an unclaimed reading at %s", async (_name, other) => {
		const bare: BridgeRecordView = { ...shown, receipt: undefined }
		const h = harness()
		h.session.waitClaimable = async () => {
			throw new BridgeFailure("RPC_FAILED")
		}
		await h.resume(bare)
		h.session.records = async () => [{ ...bare, ...other, step: "claimable" }]
		h.session.recover = async () => [{ ...bare, ...other, step: "mined" as const }]
		await h.checkShown(bare)
		expect([h.machine().step, h.machine().phase, h.machine().failure?.offer]).toEqual(STOP)
	})
})
