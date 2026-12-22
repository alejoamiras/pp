import type { Address, Hash, Hex } from "viem"
import { describe, expect, it } from "vitest"
import { BridgeFailure, NothingSent, ProviderError, type UiCode } from "./errors"
import type { Session } from "./ports"
import { type RegisterDeps, registerOwner } from "./register"
import type { SendContext } from "./sends"
import type { RegistrationCall, RegistrationStep } from "./stack-types"

const OWNER: Address = "0x00000000000000000000000000000000000000A1"
const OTHER: Address = "0x00000000000000000000000000000000000000B2"
const KEYSTORE: Address = "0x00000000000000000000000000000000000000c3"
const CHAIN = 31337

/**
 * What the wallet does once the guard lets a send through. `cancel` and `speed-up` replace the call
 * under another hash, the first with a self-transfer, the second with the same call. `unsent-retry`: the wallet
 * method is retried past the handoff, and the retry is stopped before the wallet.
 */
type Wallet =
	| "send"
	| "reject"
	| "lose"
	| "revert"
	| "no-receipt"
	| "mine-nothing"
	| "wrong-chain"
	| "rpc-fail"
	| "cancel"
	| "speed-up"
	| "unsent-retry"

const REPLACEMENT = `0x${"e".repeat(64)}` as Hash
const SETS_KEY: ReadonlySet<Wallet> = new Set(["send", "speed-up"])
const REPLACES: ReadonlySet<Wallet> = new Set(["cancel", "speed-up"])

function world(o: {
	wallets: Wallet[]
	auth?: boolean
	account?: Address
	stepRefuses?: UiCode /** The read, counted from 1, that fails. */
	stepFailsAt?: number
	/** The code that read fails with; uncoded when absent. */
	stepFailsWith?: UiCode
	/** The owner's ETH at each balance read in turn, or a read that fails; 1 ETH past the list. */
	eth?: readonly (bigint | "fail")[]
}) {
	const eth = [...(o.eth ?? [])]
	const chain = { auth: o.auth ?? false, viewing: false, block: 10n }
	const ctx: { now: SendContext & { owner: Address | null } } = {
		now: { owner: OWNER, account: o.account ?? OWNER, chainId: CHAIN, epoch: null, aztecAccounts: [] },
	}
	const steps: (bigint | undefined)[] = []
	/** Each balance read's `after`, in order. */
	const balances: (bigint | undefined)[] = []
	const asked: RegistrationCall["function"][] = []
	const pending = new Map<Hash, { fn: RegistrationCall["function"]; wallet: Wallet }>()
	const afterReceipt: (() => void)[] = []
	let n = 0
	const session: RegisterDeps["session"] = {
		owner: OWNER,
		async registrationStep(after): Promise<RegistrationStep> {
			steps.push(after)
			if (o.stepRefuses) throw new BridgeFailure(o.stepRefuses)
			if (steps.length === o.stepFailsAt)
				throw o.stepFailsWith ? new BridgeFailure(o.stepFailsWith) : new Error("the RPC dropped the read")
			if (chain.auth && chain.viewing) return { status: "registered" }
			const fn = chain.auth ? "setViewingKey" : "setAuthPolicy"
			return { status: "send", call: { function: fn, from: OWNER, to: KEYSTORE, data: "0x01" as Hex, value: 0n } }
		},
		async sendRegistration(call, handoff) {
			const wallet = o.wallets[asked.length] ?? "send"
			// The adapter reads viem's chain check, which runs before the handoff, as `CHAIN_MISMATCH`.
			if (wallet === "wrong-chain") throw new BridgeFailure("CHAIN_MISMATCH")
			if (wallet === "rpc-fail") throw new Error("the RPC dropped the fee read")
			// viem wraps whatever the provider throws, the guard's refusal included.
			try {
				handoff()
			} catch (cause) {
				throw new Error("the transaction failed", { cause })
			}
			asked.push(call.function)
			if (wallet === "reject") throw new ProviderError(4001, "User rejected the request.")
			if (wallet === "lose") throw new Error("the wallet's connection dropped")
			if (wallet === "unsent-retry") throw new NothingSent(new BridgeFailure("KEYS_REGISTERED_ELSEWHERE"))
			const hash = `0x${(++n).toString(16).padStart(64, "0")}` as Hash
			pending.set(hash, { fn: call.function, wallet })
			return hash
		},
		async registrationReceipt(hash) {
			const p = pending.get(hash)
			if (p === undefined || p.wallet === "no-receipt") return null
			chain.block++
			if (SETS_KEY.has(p.wallet)) chain[p.fn === "setAuthPolicy" ? "auth" : "viewing"] = true
			for (const f of afterReceipt.splice(0)) f()
			const mined = REPLACES.has(p.wallet) ? REPLACEMENT : hash
			return { status: p.wallet === "revert" ? "reverted" : "success", blockNumber: chain.block, hash: mined }
		},
		async ethBalance(after) {
			balances.push(after)
			const next = eth.shift() ?? 10n ** 18n
			if (next === "fail") throw new Error("the RPC dropped the balance read")
			return { wei: next, at: after ?? chain.block }
		},
	} satisfies Pick<Session, "owner" | "registrationStep" | "sendRegistration" | "registrationReceipt" | "ethBalance">
	const run = () => registerOwner({ session, live: () => ctx.now, chainId: CHAIN })
	return { chain, ctx, steps, balances, asked, afterReceipt, run }
}

const hash = (i: number) => `0x${i.toString(16).padStart(64, "0")}`
/** `done` for a call of the run that set its key under its own hash. */
const own = (i: number) => ({ hash: hash(i), replaced: false })

describe("registerOwner", () => {
	it("sends the two calls in order, reading each next step at the last receipt's block", async () => {
		const w = world({ wallets: [] })
		expect(await w.run()).toEqual({ ok: true })
		expect(w.asked).toEqual(["setAuthPolicy", "setViewingKey"])
		expect(w.steps).toEqual([undefined, 11n, 12n])
	})

	it.each([
		["an account that is not the owner", { account: OTHER }, { code: "REGISTER_FROM_OWNER" }, []],
		[
			"the keystore holding other keys",
			{ stepRefuses: "KEYS_REGISTERED_ELSEWHERE" as UiCode },
			{ code: "KEYS_REGISTERED_ELSEWHERE" },
			[],
		],
		["a wallet on another chain, before the handoff", { wallets: ["wrong-chain"] as Wallet[] }, { code: "CHAIN_MISMATCH" }, []],
		[
			"a declined second step, naming the first that mined",
			{ wallets: ["send", "reject"] as Wallet[] },
			{ code: "WALLET_REJECTED", done: own(1) },
			["setAuthPolicy", "setViewingKey"],
		],
		[
			"a declined second step after a sped-up first, naming the replacement that mined as one",
			{ wallets: ["speed-up", "reject"] as Wallet[] },
			{ code: "WALLET_REJECTED", done: { hash: REPLACEMENT, replaced: true } },
			["setAuthPolicy", "setViewingKey"],
		],
		[
			"a read failing after the first receipt, naming the call that mined",
			{ stepFailsAt: 2 },
			{ code: "MINED_UNREAD", txHash: hash(1) },
			["setAuthPolicy"],
		],
		[
			"a read failing RPC_FAILED after the first receipt, naming the call that mined",
			{ stepFailsAt: 2, stepFailsWith: "RPC_FAILED" as UiCode },
			{ code: "MINED_UNREAD", txHash: hash(1) },
			["setAuthPolicy"],
		],
		[
			"a read failing RPC_INCONSISTENT after the first receipt, naming the call that mined",
			{ stepFailsAt: 2, stepFailsWith: "RPC_INCONSISTENT" as UiCode },
			{ code: "MINED_UNREAD", txHash: hash(1) },
			["setAuthPolicy"],
		],
		[
			"a refusal of its own after the first receipt, kept as it came",
			{ stepFailsAt: 2, stepFailsWith: "KEYS_REGISTERED_ELSEWHERE" as UiCode },
			{ code: "KEYS_REGISTERED_ELSEWHERE", done: own(1) },
			["setAuthPolicy"],
		],
		[
			"a read failing after a mined second call, naming that call and the first",
			{ stepFailsAt: 3 },
			{ code: "MINED_UNREAD", txHash: hash(2), done: own(1) },
			["setAuthPolicy", "setViewingKey"],
		],
		[
			"a call the wallet cancelled with another transaction",
			{ wallets: ["cancel"] as Wallet[] },
			{ code: "REGISTRATION_REPLACED", txHash: REPLACEMENT },
			["setAuthPolicy"],
		],
		["a handed-off send with no hash", { wallets: ["lose"] as Wallet[] }, { code: "UNCERTAIN" }, ["setAuthPolicy"]],
		[
			"a retry past the handoff stopped before the wallet, naming the refusal",
			{ wallets: ["unsent-retry"] as Wallet[] },
			{ code: "KEYS_REGISTERED_ELSEWHERE" },
			["setAuthPolicy"],
		],
		["an uncoded failure before the handoff", { wallets: ["rpc-fail"] as Wallet[] }, { code: "RPC_FAILED" }, []],
		[
			"a read failing after a sped-up first call, naming the replacement that mined as unread",
			{ wallets: ["speed-up"] as Wallet[], stepFailsAt: 2 },
			{ code: "REGISTRATION_UNREAD", txHash: REPLACEMENT },
			["setAuthPolicy"],
		],
		[
			"a read failing after a cancelled first call, naming the replacement that mined as unread",
			{ wallets: ["cancel"] as Wallet[], stepFailsAt: 2 },
			{ code: "REGISTRATION_UNREAD", txHash: REPLACEMENT },
			["setAuthPolicy"],
		],
		[
			"a read failing after a reverted first call, naming that call as unread",
			{ wallets: ["revert"] as Wallet[], stepFailsAt: 2 },
			{ code: "REGISTRATION_UNREAD", txHash: hash(1) },
			["setAuthPolicy"],
		],
		[
			"a read failing after a reverted second call, naming it as unread and the first as done",
			{ wallets: ["send", "revert"] as Wallet[], stepFailsAt: 3 },
			{ code: "REGISTRATION_UNREAD", txHash: hash(2), done: own(1) },
			["setAuthPolicy", "setViewingKey"],
		],
		[
			"a refusal of its own after a cancelled first call, naming the replacement as one",
			{ wallets: ["cancel"] as Wallet[], stepFailsAt: 2, stepFailsWith: "KEYS_REGISTERED_ELSEWHERE" as UiCode },
			{ code: "KEYS_REGISTERED_ELSEWHERE", earlier: { hash: REPLACEMENT, replaced: true } },
			["setAuthPolicy"],
		],
		[
			"a read failing RPC_INCONSISTENT after a reverted first call, naming that call as unread",
			{ wallets: ["revert"] as Wallet[], stepFailsAt: 2, stepFailsWith: "RPC_INCONSISTENT" as UiCode },
			{ code: "REGISTRATION_UNREAD", txHash: hash(1) },
			["setAuthPolicy"],
		],
		[
			"a refusal of its own after a reverted first call, kept as it came and naming that call as earlier",
			{ wallets: ["revert"] as Wallet[], stepFailsAt: 2, stepFailsWith: "KEYS_REGISTERED_ELSEWHERE" as UiCode },
			{ code: "KEYS_REGISTERED_ELSEWHERE", earlier: { hash: hash(1), replaced: false } },
			["setAuthPolicy"],
		],
		[
			"a read failing before any call, naming nothing",
			{ stepFailsAt: 1, stepFailsWith: "RPC_INCONSISTENT" as UiCode },
			{ code: "RPC_INCONSISTENT" },
			[],
		],
		["a call with no receipt", { wallets: ["no-receipt"] as Wallet[] }, { code: "TX_UNCONFIRMED", txHash: hash(1) }, ["setAuthPolicy"]],
		[
			"a reverted call the chain still asks for",
			{ wallets: ["revert"] as Wallet[] },
			{ code: "REVERTED", txHash: hash(1) },
			["setAuthPolicy"],
		],
		[
			"a mined call the chain still asks for",
			{ wallets: ["mine-nothing"] as Wallet[] },
			{ code: "MINED_UNREAD", txHash: hash(1) },
			["setAuthPolicy"],
		],
		["an owner with no ETH, before any send", { eth: [0n] }, { code: "REGISTER_NO_ETH", at: 10n }, []],
		[
			"an owner left with no ETH by its first call, naming that call",
			{ eth: [1n, 0n] },
			{ code: "REGISTER_NO_ETH", done: own(1), at: 11n },
			["setAuthPolicy"],
		],
	] as const)("stops on %s", async (_, o, failure, asked) => {
		const w = world({ wallets: [], ...o })
		expect(await w.run()).toStrictEqual({ ok: false, ...failure })
		expect(w.asked).toEqual(asked)
	})

	it("a retry after a read failed past a mined call reads the chain's step first and resends nothing that mined", async () => {
		const w = world({ wallets: [], stepFailsAt: 2 })
		expect(await w.run()).toEqual({ ok: false, code: "MINED_UNREAD", txHash: hash(1) })
		expect(await w.run()).toEqual({ ok: true })
		expect(w.asked).toEqual(["setAuthPolicy", "setViewingKey"])
	})

	it("reads the balance before each send, the second no earlier than the first receipt, and sends anyway when it fails", async () => {
		const w = world({ wallets: [], eth: ["fail", "fail"] })
		expect(await w.run()).toEqual({ ok: true })
		expect(w.asked).toEqual(["setAuthPolicy", "setViewingKey"])
		expect(w.balances).toEqual([undefined, 11n])
	})

	it("refuses the second step once the selected account changed after the first receipt", async () => {
		const w = world({ wallets: [] })
		w.afterReceipt.push(() => {
			w.ctx.now = { ...w.ctx.now, account: OTHER }
		})
		expect(await w.run()).toEqual({ ok: false, code: "CONTEXT_CHANGED", done: own(1) })
		expect(w.asked).toEqual(["setAuthPolicy"])
		expect(w.chain).toMatchObject({ auth: true, viewing: false })
	})

	it.each([null, OTHER])(
		"refuses the second step once the owner became %s after the first receipt, the account and chain unchanged",
		async (owner) => {
			const w = world({ wallets: [] })
			w.afterReceipt.push(() => {
				w.ctx.now = { ...w.ctx.now, owner }
			})
			expect(await w.run()).toEqual({ ok: false, code: "CONTEXT_CHANGED", done: own(1) })
			expect(w.asked).toEqual(["setAuthPolicy"])
		},
	)

	it.each([
		["the second call again, once it reverted", "revert", hash(2)],
		["the second call again, once it mined", "mine-nothing", hash(2)],
		["the second call again, once the wallet replaced it", "cancel", REPLACEMENT],
	] as const)("reads a third call asked for as stalled: %s", async (_, second, txHash) => {
		const w = world({ wallets: ["send", second] })
		expect(await w.run()).toStrictEqual({ ok: false, code: "REGISTRATION_STALLED", txHash, done: own(1) })
		expect(w.asked).toEqual(["setAuthPolicy", "setViewingKey"])
	})

	it.each([
		["replaced", "speed-up", REPLACEMENT, "REGISTRATION_STALLED"],
		["reverted", "revert", hash(2), "REGISTRATION_STALLED"],
		["mined", "send", hash(2), "REGISTRATION_STALLED"],
	] as const)("reads a third call asked for, the second %s, as %s", async (_, second, txHash, code) => {
		const w = world({ wallets: ["send", second] })
		// At the second receipt, a reorg drops the first call.
		w.afterReceipt.push(() =>
			w.afterReceipt.push(() => {
				w.chain.auth = false
			}),
		)
		expect(await w.run()).toEqual({ ok: false, code, txHash, done: own(1) })
	})

	it.each([
		["refuses a sign-in with no account as not the owner, before reading any step", { account: null }, "REGISTER_FROM_OWNER"],
		["refuses a wallet on another chain before reading any step", { chainId: 1 }, "CHAIN_MISMATCH"],
	] as const)("%s", async (_, now, code) => {
		const w = world({ wallets: [] })
		w.ctx.now = { ...w.ctx.now, ...now }
		expect(await w.run()).toStrictEqual({ ok: false, code })
		expect(w.steps).toEqual([])
	})

	it("sends through the demo sender while the page keeps it chosen, and refuses the next step once it does not", async () => {
		const kept = world({ wallets: [] })
		kept.ctx.now = { ...kept.ctx.now, demo: true }
		expect(await kept.run()).toEqual({ ok: true })
		const dropped = world({ wallets: [] })
		dropped.ctx.now = { ...dropped.ctx.now, demo: true }
		dropped.afterReceipt.push(() => {
			dropped.ctx.now = { ...dropped.ctx.now, demo: false }
		})
		expect(await dropped.run()).toEqual({ ok: false, code: "CONTEXT_CHANGED", done: own(1) })
	})

	it("names a reverted call that the chain moved past as an earlier transaction, never as done", async () => {
		const w = world({ wallets: ["revert", "reject"] })
		w.afterReceipt.push(() => {
			w.chain.auth = true
		})
		expect(await w.run()).toStrictEqual({ ok: false, code: "WALLET_REJECTED", earlier: { hash: hash(1), replaced: false } })
	})

	it("names a cancelled call the chain moved past as a replacement, never as the transaction that set its key", async () => {
		const w = world({ wallets: ["cancel", "reject"] })
		w.afterReceipt.push(() => {
			w.chain.auth = true
		})
		expect(await w.run()).toStrictEqual({ ok: false, code: "WALLET_REJECTED", done: { hash: REPLACEMENT, replaced: true } })
	})

	it("never credits a replacement with a key when the read after it asks for the other key", async () => {
		const w = world({ wallets: ["cancel", "reject"], auth: true })
		// The viewing-key call is cancelled, and a reorg drops the authorisation key.
		w.afterReceipt.push(() => {
			w.chain.auth = false
		})
		expect(await w.run()).toStrictEqual({ ok: false, code: "WALLET_REJECTED", earlier: { hash: REPLACEMENT, replaced: true } })
	})

	it("goes on from a call the wallet sped up, under the replacement's hash", async () => {
		const w = world({ wallets: ["speed-up"] })
		expect(await w.run()).toEqual({ ok: true })
		expect(w.asked).toEqual(["setAuthPolicy", "setViewingKey"])
	})

	it("goes on after a revert when the chain moved past that call, as when another tab sent it first", async () => {
		const w = world({ wallets: ["revert"] })
		w.afterReceipt.push(() => {
			w.chain.auth = true
		})
		expect(await w.run()).toEqual({ ok: true })
		expect(w.asked).toEqual(["setAuthPolicy", "setViewingKey"])
	})
})
