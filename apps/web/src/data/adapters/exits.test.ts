import { AztecAddress as SdkAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import type { ExecutionPayload } from "@aztec-labs/aztec.js/tx"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import {
	type BridgeClient,
	BridgeClientError,
	bridgeNode,
	type ExitTicket as CoreExitTicket,
	type ExitStatus,
	NODE_REQUEST_DEADLINE_MS,
	type TicketEvent,
} from "@pp/bridge-core"
import type { Address, Hash, Hex, WalletClient } from "viem"
import { describe, expect, onTestFinished, test, vi } from "vitest"
import { exitKey } from "../../app/queries"
import type { StackManifestJson } from "../../build/target"
import { stageManifest } from "../capabilities"
import { BridgeFailure, ProviderError } from "../errors"
import { bindAztecSend, bindL1Send, type SendContext } from "../sends"
import type { AztecAddress, ExitTicket, SettleOutcome } from "../stack-types"
import type { HeldWallet } from "../wallet/connector"
import { parseGrant } from "../wallet/grant"
import type { AztecDeps } from "./aztec"
import { type ExitDeps, stackExits } from "./exits"
import { stackL1 } from "./l1"
import { handled } from "../../test-utils/handled"

const A32 = (n: string) => `0x${n.repeat(32)}` as AztecAddress
const [HUB, TOKEN, FPC, ME] = [A32("08"), A32("09"), A32("0c"), A32("1c")]
const PORTAL: Address = "0x0707070707070707070707070707070707070707"
const PAYEE: Address = "0x00000000000000000000000000000000000000d4"
const SENDER: Address = "0x00000000000000000000000000000000000000b2"
const DEPLOYMENT = `31337:${PORTAL}:${HUB}`
const L2_TX = A32("ab") as Hex
const L1_TX: Hash = `0x${"ef".repeat(32)}`
const ROLLUP = 5
const LABEL = 7n

const RAGEQUIT = {
	calls: [
		{ to: FPC, name: "sponsor_unconditionally" },
		{ to: HUB, name: "ragequit" },
	],
} as unknown as ExecutionPayload

const GRANT = parseGrant(stageManifest("2a", { hub: HUB, token: TOKEN, sponsoredFpc: FPC }), {
	granted: stageManifest("2a", { hub: HUB, token: TOKEN, sponsoredFpc: FPC }).capabilities.map((c) =>
		c.type === "accounts" ? { ...c, accounts: [{ alias: "a", item: ME }] } : c,
	),
})

const mined = { status: "proposed", isPending: () => false, isDropped: () => false, isMined: () => true, hasExecutionSucceeded: () => true }

function aztecWallet() {
	return {
		getAccounts: vi.fn(async () => [{ alias: "me", item: SdkAddress.fromStringUnsafe(ME) }]),
		getChainInfo: vi.fn(async () => ({ chainId: new Fr(31337n), version: new Fr(BigInt(ROLLUP)) })),
		registerContract: vi.fn(async () => {}),
		sendTx: vi.fn(async () => ({ txHash: { toString: () => A32("dd") } })),
	}
}

/** The exits adapter over fakes at the bridge client and the Aztec wallet, with the page's live context. */
function rig(notes: bigint[] = [40n], over: Partial<ExitDeps> = {}) {
	const wallet = aztecWallet()
	let held: HeldWallet | null = { epoch: 3, wallet: wallet as unknown as Wallet, grant: GRANT, kind: "extension" }
	const ctx: { -readonly [K in keyof SendContext]: SendContext[K] } = { account: SENDER, chainId: 31337, epoch: 3, aztecAccounts: [ME] }
	const aztec: AztecDeps = {
		deployment: { hub: HUB, token: TOKEN, chainId: 31337 },
		node: {
			getContract: vi.fn(async (a: unknown) => ({ address: a })),
			getTxReceipt: vi.fn(async (txHash: unknown) => ({ ...mined, txHash })),
			getNodeInfo: vi.fn(async () => ({ l1ChainId: 31337, rollupVersion: ROLLUP })),
		} as never,
		current: () => held,
	}
	const gate = { reached: () => {}, open: Promise.resolve(), release: () => {} }
	const client = {
		ragequitPayload: vi.fn(async (_a: unknown) => {
			gate.reached()
			await gate.open
			return RAGEQUIT
		}),
		exitTicketEvents: vi.fn(async (_a: { payee?: Address; fromBlock?: bigint }) => ({ events: [] as TicketEvent[], finalized: 0 })),
		exitTicketsInTx: vi.fn(async (tx: Hex, group: readonly TicketEvent[]) =>
			group.map((e, i) => ({ ...e.body, l2TxHash: tx, messageIndexInTx: i }) as CoreExitTicket),
		),
		exitStatus: vi.fn(async (_t: CoreExitTicket): Promise<ExitStatus> => "proving"),
		settle: vi.fn(async (_t: CoreExitTicket, _w: WalletClient): Promise<Hash> => L1_TX),
		settleBatch: vi.fn(async (_ts: readonly CoreExitTicket[], _w: WalletClient): Promise<SettleOutcome[]> => []),
	}
	const readNotes = vi.fn(async (_owner: AztecAddress, _label: bigint) => notes)
	const exits = stackExits({
		manifest: {} as StackManifestJson,
		deployment: { id: DEPLOYMENT },
		aztec,
		notes: readNotes,
		l1: { settleWallet: vi.fn() } as unknown as ExitDeps["l1"],
		client: client as unknown as BridgeClient,
		...over,
	})
	const ragequit = (amount: bigint) =>
		exits.ragequit(ME, { payee: PAYEE, label: LABEL, amount }, { ...bindAztecSend(() => ctx, ME), live: () => true })
	return {
		exits,
		wallet,
		client,
		readNotes,
		ctx,
		ragequit,
		/** Replaces the live connection with a fresh wallet's, which must see no send either. */
		replace: () => {
			const next = aztecWallet()
			held = { epoch: 4, wallet: next as unknown as Wallet, grant: GRANT, kind: "extension" }
			return next
		},
		holdPayload: () => {
			let reach = () => {}
			const reached = new Promise<void>((r) => (reach = r))
			gate.reached = reach
			gate.open = new Promise<void>((r) => (gate.release = r))
			return reached
		},
		gate,
	}
}

describe("the exits adapter", () => {
	test("burns the one exact chunk the label's notes make at the send, and refuses an amount they no longer make in one call", async () => {
		const ok = rig([25n, 15n])
		await expect(ok.ragequit(40n)).resolves.toMatchObject({ status: "success" })
		expect(ok.readNotes).toHaveBeenCalledWith(ME, LABEL)
		expect(ok.client.ragequitPayload).toHaveBeenCalledWith({ payee: PAYEE, amount: 40n, label: LABEL })
		const [payload, opts] = ok.wallet.sendTx.mock.calls[0] as unknown as [ExecutionPayload, { from: { toString(): string } }]
		expect([payload, opts.from.toString()]).toEqual([RAGEQUIT, ME])

		// [30, 15] burns 30 or 45, never 40; nine notes of 5 burn 45 only in two calls.
		for (const [notes, amount] of [
			[[30n, 15n], 40n],
			[Array<bigint>(9).fill(5n), 45n],
		] as const) {
			const r = rig([...notes])
			await expect(r.ragequit(amount)).rejects.toMatchObject({ code: "NO_EXACT_CHUNKS" })
			expect(r.client.ragequitPayload).not.toHaveBeenCalled()
			expect(r.wallet.sendTx).not.toHaveBeenCalled()
		}
	})

	test("burns nothing when the label's notes make no chunk at all, as with no notes and no amount", async () => {
		const r = rig([])
		await expect(r.ragequit(undefined as unknown as bigint)).rejects.toMatchObject({ code: "NO_EXACT_CHUNKS" })
		expect(r.client.ragequitPayload).not.toHaveBeenCalled()
	})

	const CHANGES = {
		"connection replaced": (r: ReturnType<typeof rig>) => {
			r.ctx.epoch = 4
			return r.replace()
		},
		"connection replaced before the page hears of it": (r: ReturnType<typeof rig>) => r.replace(),
		"account left the page's connection": (r: ReturnType<typeof rig>) => {
			r.ctx.aztecAccounts = []
		},
		// The same channel, no disconnect: only the wallet's own answers show these.
		"account dropped by the wallet": (r: ReturnType<typeof rig>) => void r.wallet.getAccounts.mockResolvedValue([]),
		"wallet moved to another rollup": (r: ReturnType<typeof rig>) =>
			void r.wallet.getChainInfo.mockResolvedValue({ chainId: new Fr(31337n), version: new Fr(BigInt(ROLLUP + 1)) }),
	} as const

	test.each(Object.keys(CHANGES) as (keyof typeof CHANGES)[])(
		"a change while the ragequit is held (%s) reaches no sendTx",
		async (change) => {
			const r = rig()
			const reached = r.holdPayload()
			const run = handled(r.ragequit(40n))
			await reached
			const next = CHANGES[change](r)
			r.gate.release()
			await expect(run).rejects.toMatchObject({ code: expect.stringMatching(/^(CONTEXT_CHANGED|RECIPIENT_NOT_IN_WALLET)$/) })
			expect(r.wallet.sendTx).not.toHaveBeenCalled()
			if (next) expect(next.sendTx).not.toHaveBeenCalled()
		},
	)

	const event = (tx: Hex, block: number, amount = 25n): TicketEvent => ({
		body: { kind: "ragequit", token: TOKEN, payee: PAYEE, amount, label: LABEL },
		tx,
		block,
		blockHash: `0x${block.toString(16).padStart(64, "0")}`,
		anchor: { number: 99, hash: `0x${"99".repeat(32)}` },
	})
	const [TX_A, TX_B, TX_C] = [A32("a1"), A32("b2"), A32("c3")] as Hex[]
	const txsRead = (r: ReturnType<typeof rig>) => r.client.exitTicketsInTx.mock.calls.map(([tx]) => tx)

	test("lists one row per ticket event, keyed by deployment, transaction and message index, and reads each status on its own", async () => {
		const r = rig()
		r.client.exitTicketEvents.mockResolvedValue({ events: [event(L2_TX, 3), event(L2_TX, 3)], finalized: 2 })
		const rows = await r.exits.tickets(PAYEE)
		const body = event(L2_TX, 3).body
		expect(rows).toEqual(
			[0, 1].map((i) => ({
				key: { deployment: DEPLOYMENT, l2TxHash: L2_TX, messageIndexInTx: i },
				body,
				ticket: { ...body, l2TxHash: L2_TX, messageIndexInTx: i },
			})),
		)
		expect(r.client.exitTicketEvents).toHaveBeenCalledWith({ payee: PAYEE, fromBlock: undefined })
		r.client.exitStatus.mockImplementation(async (t) => (t.messageIndexInTx === 0 ? "settled" : "ready"))
		await expect(Promise.all(rows.map((v) => r.exits.status(v.ticket as CoreExitTicket as never)))).resolves.toEqual([
			"settled",
			"ready",
		])
	})

	test("lists a transaction whose tickets cannot be read as unreadable rows, and every other transaction's rows as read", async () => {
		const r = rig()
		r.client.exitTicketEvents.mockResolvedValueOnce({ events: [event(TX_A, 3), event(TX_A, 3), event(TX_B, 4)], finalized: 9 })
		r.client.exitTicketEvents.mockResolvedValue({ events: [], finalized: 9 })
		r.client.exitTicketsInTx.mockImplementation(async (tx, group) => {
			if (tx === TX_A) throw new BridgeClientError("RPC_FAILED", { source: "HttpRequestError" })
			// A ticket under another token is no ticket of this deployment's.
			return group.map((e, i) => ({ ...e.body, token: "0x01", l2TxHash: tx, messageIndexInTx: i }) as CoreExitTicket)
		})
		const failed = await r.exits.tickets(PAYEE)
		expect(failed.map((v) => [v.key.l2TxHash, v.key.unread, v.ticket, v.body.token])).toEqual([
			[TX_A, PAYEE, null, TOKEN],
			[TX_A, PAYEE, null, TOKEN],
			[TX_B, PAYEE, null, TOKEN],
		])
		// A finalized transaction whose read failed is read again at the next poll.
		r.client.exitTicketsInTx.mockImplementation(async (tx, group) => {
			if (tx === TX_A) throw new BridgeClientError("RPC_FAILED", { source: "HttpRequestError" })
			return group.map((e, i) => ({ ...e.body, l2TxHash: tx, messageIndexInTx: i }) as CoreExitTicket)
		})
		const rows = await r.exits.tickets(PAYEE)
		expect(rows.map((v) => [v.key.l2TxHash, v.ticket === null])).toEqual([
			[TX_A, true],
			[TX_A, true],
			[TX_B, false],
		])
	})

	test("keeps what the node has finalized for the session: a later poll reads only events above it and no finalized transaction again", async () => {
		const r = rig()
		r.client.exitTicketEvents.mockResolvedValueOnce({ events: [event(TX_A, 5), event(TX_B, 9)], finalized: 7 })
		expect((await r.exits.tickets(PAYEE)).map((v) => v.key.l2TxHash)).toEqual([TX_A, TX_B])

		r.client.exitTicketEvents.mockResolvedValueOnce({ events: [event(TX_B, 9), event(TX_C, 10)], finalized: 9 })
		expect((await r.exits.tickets(PAYEE)).map((v) => v.key.l2TxHash)).toEqual([TX_A, TX_B, TX_C])
		expect(r.client.exitTicketEvents).toHaveBeenLastCalledWith({ payee: PAYEE, fromBlock: 8n })

		r.client.exitTicketEvents.mockResolvedValueOnce({ events: [event(TX_C, 10)], finalized: 9 })
		expect((await r.exits.tickets(PAYEE)).map((v) => v.key.l2TxHash)).toEqual([TX_A, TX_B, TX_C])
		expect(r.client.exitTicketEvents).toHaveBeenLastCalledWith({ payee: PAYEE, fromBlock: 10n })
		expect(txsRead(r)).toEqual([TX_A, TX_B, TX_B, TX_C, TX_C])
	})

	test("forgets what it kept for the session, and a listing still running when it forgets keeps nothing", async () => {
		const r = rig()
		r.client.exitTicketEvents.mockResolvedValueOnce({ events: [event(TX_A, 5)], finalized: 7 })
		await r.exits.tickets(PAYEE)
		r.exits.forget()
		r.client.exitTicketEvents.mockResolvedValueOnce({ events: [event(TX_A, 5)], finalized: 7 })
		await r.exits.tickets(PAYEE)
		expect(r.client.exitTicketEvents).toHaveBeenLastCalledWith({ payee: PAYEE, fromBlock: undefined })

		let answer: (v: { events: TicketEvent[]; finalized: number }) => void = () => {}
		r.client.exitTicketEvents.mockImplementationOnce(() => new Promise((ok) => (answer = ok)))
		const running = r.exits.tickets(PAYEE)
		await vi.waitFor(() => expect(r.client.exitTicketEvents).toHaveBeenCalledTimes(3))
		r.exits.forget()
		answer({ events: [event(TX_B, 9)], finalized: 9 })
		await running
		r.client.exitTicketEvents.mockResolvedValueOnce({ events: [event(TX_B, 9)], finalized: 9 })
		await r.exits.tickets(PAYEE)
		expect(r.client.exitTicketEvents).toHaveBeenLastCalledWith({ payee: PAYEE, fromBlock: undefined })
		expect(txsRead(r)).toEqual([TX_A, TX_A, TX_A, TX_B, TX_B])
	})

	test("a listing or status read after forget never joins one started before it", async () => {
		const r = rig()
		r.client.exitTicketEvents.mockImplementationOnce(() => new Promise(() => {}))
		r.client.exitStatus.mockImplementationOnce(() => new Promise(() => {}))
		const t = { ...event(TX_A, 3).body, l2TxHash: TX_A, messageIndexInTx: 0 } as ExitTicket
		void r.exits.tickets(PAYEE)
		void r.exits.status(t)
		await vi.waitFor(() => expect(r.client.exitStatus).toHaveBeenCalledTimes(1))
		r.exits.forget()
		r.client.exitTicketEvents.mockResolvedValueOnce({ events: [event(TX_B, 9)], finalized: 9 })
		expect((await r.exits.tickets(PAYEE)).map((v) => v.key.l2TxHash)).toEqual([TX_B])
		await expect(r.exits.status(t)).resolves.toBe("proving")
		expect(r.client.exitTicketEvents).toHaveBeenCalledTimes(2)
		expect(r.client.exitStatus).toHaveBeenCalledTimes(2)
	})

	test("transaction reads the node never answers end at the bridge node's deadline, free their slots, and list their rows as unread", async () => {
		vi.useFakeTimers()
		onTestFinished(() => {
			vi.useRealTimers()
			vi.unstubAllGlobals()
		})
		vi.stubGlobal(
			"fetch",
			(_url: string, init: { signal?: AbortSignal }) =>
				new Promise((_, fail) => init.signal?.addEventListener("abort", () => fail(init.signal?.reason))),
		)
		const node = bridgeNode("http://127.0.0.1:9")
		const r = rig()
		// Four transactions, one read each: every slot holds a read the node never answers.
		const txs = [TX_A, TX_B, TX_C, L2_TX]
		r.client.exitTicketEvents.mockResolvedValue({ events: txs.map((tx, i) => event(tx, 3 + i)), finalized: 0 })
		r.client.exitTicketsInTx.mockImplementation(async () => {
			await node.getChainTips()
			return []
		})
		let statusRead = false
		r.client.exitStatus.mockImplementation(async () => {
			statusRead = true
			return "proving"
		})
		const listing = r.exits.tickets(PAYEE)
		await vi.waitFor(() => expect(r.client.exitTicketsInTx).toHaveBeenCalledTimes(4))
		const status = r.exits.status({ ...event(TX_A, 3).body, l2TxHash: TX_A, messageIndexInTx: 0 } as ExitTicket)
		// The fourth attempt starts at 96 s and is still running at 120 s.
		await vi.advanceTimersByTimeAsync(4 * NODE_REQUEST_DEADLINE_MS)
		expect(statusRead).toBe(false)
		await vi.advanceTimersByTimeAsync(6_000)
		expect((await listing).map((v) => [v.key.l2TxHash, v.key.unread, v.ticket])).toEqual(txs.map((tx) => [tx, PAYEE, null]))
		expect(await status).toBe("proving")
	})

	test("lists the payee's own exit with its status among a thousand others whose status reads partly fail, with few reads in flight, largest first", async () => {
		const r = rig()
		const OWN_TX = A32("0e") as Hex
		const tx = (i: number) => `0x${i.toString(16).padStart(64, "0")}` as Hex
		const others = Array.from({ length: 1000 }, (_, i) => event(tx(Math.floor(i / 5) + 1), 3, 1n))
		let inFlight = 0
		let most = 0
		const counted =
			<A extends unknown[], T>(read: (...a: A) => Promise<T>) =>
			async (...a: A) => {
				most = Math.max(most, ++inFlight)
				await new Promise((ok) => setTimeout(ok, 0))
				try {
					return await read(...a)
				} finally {
					inFlight--
				}
			}
		// A second payee's listing shares the same bound.
		r.client.exitTicketEvents.mockImplementation(
			counted(async (a) => ({
				events: a.payee === PAYEE ? [...others.slice(0, 500), event(OWN_TX, 3), ...others.slice(500)] : [],
				finalized: 9,
			})),
		)
		r.client.exitTicketsInTx.mockImplementation(
			counted(async (tx, group) => group.map((e, i) => ({ ...e.body, l2TxHash: tx, messageIndexInTx: i }) as CoreExitTicket)),
		)
		const asked: Hex[] = []
		r.client.exitStatus.mockImplementation(
			counted(async (t) => {
				asked.push(t.l2TxHash)
				if (t.l2TxHash === OWN_TX) return "ready"
				if (asked.length % 7 === 0) throw new BridgeClientError("RPC_FAILED", { source: "HttpRequestError" })
				return "proving"
			}),
		)
		const [rows] = await Promise.all([r.exits.tickets(PAYEE), r.exits.tickets(SENDER)])
		expect(rows).toHaveLength(1001)
		const statuses = await Promise.allSettled(rows.map((v) => r.exits.status(v.ticket as never)))
		expect(statuses[500]).toEqual({ status: "fulfilled", value: "ready" })
		// The first reads start as they arrive; the own exit, the largest, goes next.
		expect(asked.indexOf(OWN_TX)).toBeLessThanOrEqual(4)
		expect(most).toBe(4)
	})

	test("reads a row's first status before any row's re-read, however large, so rows polled again cannot hold it back", async () => {
		const r = rig()
		const ticket = (tx: Hex, amount: bigint) =>
			({ kind: "public", token: TOKEN, payee: PAYEE, amount, l2TxHash: tx, messageIndexInTx: 0 }) as CoreExitTicket
		const large = [TX_A, TX_B, TX_C, L2_TX, A32("d4") as Hex].map((tx) => ticket(tx, 100n))
		for (const t of large) await r.exits.status(t as never)
		const asked: Hex[] = []
		const held: (() => void)[] = []
		r.client.exitStatus.mockImplementation(async (t) => {
			asked.push(t.l2TxHash)
			await new Promise<void>((ok) => held.push(ok))
			return "ready"
		})
		const small = ticket(A32("e5") as Hex, 1n)
		const reads = [...large, small].map((t) => r.exits.status(t as never))
		await vi.waitFor(() => expect(held).toHaveLength(4))
		held[0]?.()
		await vi.waitFor(() => expect(asked).toHaveLength(5))
		expect(asked[4]).toBe(small.l2TxHash)
		for (let i = 1; i < 6; i++) {
			await vi.waitFor(() => expect(held.length).toBeGreaterThan(i))
			held[i]?.()
		}
		await Promise.all(reads)
	})

	test("ranks a row read again after a failed first read as a re-read, below a smaller row's first read", async () => {
		const r = rig()
		const ticket = (tx: Hex, amount: bigint) =>
			({ kind: "public", token: TOKEN, payee: PAYEE, amount, l2TxHash: tx, messageIndexInTx: 0 }) as CoreExitTicket
		const large = ticket(TX_A, 100n)
		r.client.exitStatus.mockRejectedValueOnce(new BridgeClientError("RPC_FAILED", { source: "HttpRequestError" }))
		await expect(r.exits.status(large as never)).rejects.toMatchObject({ code: "RPC_FAILED" })
		const asked: Hex[] = []
		const held: (() => void)[] = []
		r.client.exitStatus.mockImplementation(async (t) => {
			asked.push(t.l2TxHash)
			await new Promise<void>((ok) => held.push(ok))
			return "ready"
		})
		const busy = [TX_B, TX_C, L2_TX, A32("d4") as Hex].map((tx) => r.exits.status(ticket(tx, 1n) as never))
		await vi.waitFor(() => expect(held).toHaveLength(4))
		const reads = [r.exits.status(large as never), r.exits.status(ticket(A32("e5") as Hex, 1n) as never)]
		held[0]?.()
		await vi.waitFor(() => expect(asked).toHaveLength(5))
		expect(asked[4]).toBe(A32("e5"))
		for (let i = 1; i < 6; i++) {
			await vi.waitFor(() => expect(held.length).toBeGreaterThan(i))
			held[i]?.()
		}
		await Promise.all([...busy, ...reads])
	})

	test("re-reads a larger row first, and a smaller row's re-read is passed by fewer than AGE later re-reads one bit larger", async () => {
		const r = rig()
		const ticket = (i: number, amount: bigint) =>
			({
				kind: "public",
				token: TOKEN,
				payee: PAYEE,
				amount,
				l2TxHash: A32(i.toString(16).padStart(2, "0")),
				messageIndexInTx: 0,
			}) as CoreExitTicket
		const small = ticket(1, 1n)
		const larger = Array.from({ length: 300 }, (_, i) => ({
			...ticket(1, 2n),
			l2TxHash: `0x${(i + 1).toString(16).padStart(64, "0")}` as Hex,
		}))
		const busy = [2, 3, 4, 5].map((i) => ticket(i, 1n))
		// Each row is read once first, so every read below is a re-read.
		await Promise.all([small, ...larger, ...busy].map((t) => r.exits.status(t as never)))
		const asked: Hex[] = []
		const held: (() => void)[] = []
		r.client.exitStatus.mockImplementation(async (t) => {
			asked.push(t.l2TxHash)
			await new Promise<void>((ok) => held.push(ok))
			return "proving"
		})
		const holding = busy.map((t) => r.exits.status(t as never))
		await vi.waitFor(() => expect(held).toHaveLength(4))
		const reads = [small, ...larger].map((t) => r.exits.status(t as never))
		for (let i = 0; i < 4 + 1 + larger.length; i++) {
			await vi.waitFor(() => expect(held.length).toBeGreaterThan(i))
			held[i]?.()
		}
		await Promise.all([...holding, ...reads])
		// AGE is 256: the first 255 larger re-reads pass the small one, and the 256th, at its rank, came after it.
		expect(asked.slice(4).indexOf(small.l2TxHash)).toBe(255)
	})

	test("starts a shown row's status read while a long listing's transaction reads wait, and reads the largest transaction next", async () => {
		const r = rig()
		const tx = (i: number) => `0x${(i + 1).toString(16).padStart(64, "0")}` as Hex
		const events = Array.from({ length: 20 }, (_, i) => event(tx(i), 3, i === 19 ? 1000n : 25n))
		r.client.exitTicketEvents.mockResolvedValue({ events, finalized: 0 })
		const held: (() => void)[] = []
		r.client.exitTicketsInTx.mockImplementation(async (h, group) => {
			await new Promise<void>((ok) => held.push(ok))
			return group.map((e, i) => ({ ...e.body, l2TxHash: h, messageIndexInTx: i }) as CoreExitTicket)
		})
		let txReadsAtStatus = -1
		r.client.exitStatus.mockImplementation(async () => {
			txReadsAtStatus = r.client.exitTicketsInTx.mock.calls.length
			return "proving"
		})
		const shown: Hex[] = []
		const listing = r.exits.tickets(PAYEE, (rows) => shown.push(...rows.map((v) => v.key.l2TxHash)))
		await vi.waitFor(() => expect(held).toHaveLength(4))
		held[0]?.()
		await vi.waitFor(() => expect(shown).toEqual([tx(0)]))
		// Of five reads started, one is the largest transaction's, ahead of the fifteen smaller ones listed before it.
		expect(txsRead(r)).toHaveLength(5)
		expect(txsRead(r)).toContain(tx(19))
		const status = r.exits.status({ ...events[0]!.body, l2TxHash: tx(0), messageIndexInTx: 0 } as ExitTicket)
		// The next free slot goes to the status read, ahead of the fifteen transaction reads still waiting.
		held[1]?.()
		await expect(status).resolves.toBe("proving")
		expect(txReadsAtStatus).toBe(5)
		for (let i = 2; i < 20; i++) {
			await vi.waitFor(() => expect(held.length).toBeGreaterThan(i))
			held[i]?.()
		}
		expect((await listing).map((v) => v.key.l2TxHash)).toEqual(events.map((e) => e.tx))
		expect(shown.toSorted()).toEqual(events.map((e) => e.tx).toSorted())
	})

	test("joins a status read or a listing to the one already queued or running for the same row or payee", async () => {
		const r = rig()
		const t = { kind: "public", token: TOKEN, payee: PAYEE, amount: 1n, l2TxHash: TX_A, messageIndexInTx: 0 } as CoreExitTicket
		await Promise.all([r.exits.status(t as never), r.exits.status(t as never)])
		await Promise.all([r.exits.tickets(PAYEE), r.exits.tickets(PAYEE.toUpperCase() as Address)])
		expect([r.client.exitStatus.mock.calls.length, r.client.exitTicketEvents.mock.calls.length]).toEqual([1, 1])
		await r.exits.status(t as never)
		expect(r.client.exitStatus.mock.calls.length).toBe(2)
	})

	test("lists each payee's own tickets of a finalized transaction that pays two payees, whichever is listed first", async () => {
		const r = rig()
		const pays = (payee: Address): TicketEvent => ({ ...event(TX_A, 3), body: { ...event(TX_A, 3).body, payee } })
		r.client.exitTicketEvents.mockImplementation(async (a) => ({ events: [pays(a.payee as Address)], finalized: 9 }))
		for (const payee of [PAYEE, SENDER, PAYEE]) {
			expect((await r.exits.tickets(payee)).map((v) => v.body.payee)).toEqual([payee])
		}
		// Unreadable, each payee's rows still keep keys of their own.
		r.client.exitTicketEvents.mockImplementation(async (a) => ({
			events: [{ ...pays(a.payee as Address), tx: TX_B, block: 10 }],
			finalized: 9,
		}))
		r.client.exitTicketsInTx.mockRejectedValue(new BridgeClientError("RPC_FAILED", { source: "HttpRequestError" }))
		const keys = [...(await r.exits.tickets(PAYEE)), ...(await r.exits.tickets(SENDER))].filter((v) => v.ticket === null).map(exitKey)
		expect(new Set(keys).size).toBe(2)
	})

	test("settles from the sender through the injected wallet pinned to it and the target's chain; a refused handoff sends nothing", async () => {
		const asked: string[] = []
		const injected = {
			request: vi.fn(async ({ method }: { method: string }) => {
				asked.push(method)
				return L1_TX
			}),
		}
		const l1 = stackL1({ l1ChainId: 31337, l1RpcUrl: "http://127.0.0.1:8545" }, injected)
		const r = rig([40n], { l1 })
		r.client.settle.mockImplementation(async (_t, w) => {
			expect([w.account?.address, w.chain?.id]).toEqual([SENDER, 31337])
			return (await w.request({ method: "eth_sendTransaction", params: [{ from: SENDER, to: PORTAL }] })) as Hash
		})
		const t = { kind: "public", token: TOKEN, payee: PAYEE, amount: 25n, l2TxHash: L2_TX, messageIndexInTx: 0 } as const
		const live = () => r.ctx
		await expect(r.exits.settle(t, { sender: SENDER, demo: false }, bindL1Send(live, SENDER, 31337))).resolves.toBe(L1_TX)
		expect(asked).toEqual(["eth_sendTransaction"])

		r.ctx.account = "0x00000000000000000000000000000000000000c3"
		const moved = bindL1Send(live, SENDER, 31337)
		await expect(r.exits.settle(t, { sender: SENDER, demo: false }, moved)).rejects.toMatchObject({ code: 4001 })
		expect(asked).toEqual(["eth_sendTransaction"])
		expect(moved.refused()).toBe(true)
	})

	test("reads the user's refusal of a settle as the wallet's no, and any other client failure as it came", async () => {
		const r = rig([40n])
		const t = { kind: "public", token: TOKEN, payee: PAYEE, amount: 25n, l2TxHash: L2_TX, messageIndexInTx: 0 } as const
		const on = bindL1Send(() => r.ctx, SENDER, 31337)
		r.client.settle.mockRejectedValueOnce(new BridgeClientError("RPC_FAILED", { source: "UserRejectedRequestError" }))
		await expect(r.exits.settle(t, { sender: SENDER, demo: false }, on)).rejects.toBeInstanceOf(ProviderError)
		r.client.settle.mockRejectedValueOnce(new BridgeClientError("RPC_FAILED", { source: "HttpRequestError" }))
		await expect(r.exits.settle(t, { sender: SENDER, demo: false }, on)).rejects.toMatchObject({ code: "RPC_FAILED" })
	})

	// Fails if a collect asks the client, and so the enclave's policy, before the page's signer check passes, or if a
	// failed check lets the wallet be asked for anything.
	test("a collect runs the page's signer check before the client, and one whose check fails asks nothing more", async () => {
		const asked: string[] = []
		let check: () => Promise<unknown> = async () => undefined
		const tee = vi.fn(async () => {
			asked.push("check")
			return check()
		})
		const settleWallet = vi.fn((..._a: unknown[]) => ({}) as WalletClient)
		const enclave = { tee, signing: vi.fn() } as unknown as ExitDeps["enclave"]
		const r = rig([40n], { enclave, l1: { settleWallet } as unknown as ExitDeps["l1"] })
		r.client.settle.mockImplementation(async () => {
			asked.push("settle")
			return L1_TX
		})
		r.client.settleBatch.mockImplementation(async () => {
			asked.push("batch")
			return []
		})
		const t = { kind: "ragequit", token: TOKEN, payee: PAYEE, amount: 25n, label: LABEL, l2TxHash: L2_TX, messageIndexInTx: 0 } as const
		const on = bindL1Send(() => r.ctx, SENDER, 31337)
		await r.exits.settle(t, { sender: SENDER, demo: false }, on)
		await r.exits.settleBatch([t], { sender: SENDER, demo: false }, on)
		expect(asked).toEqual(["check", "settle", "check", "batch"])
		check = async () => Promise.reject(new BridgeFailure("SIGNER_UNTRUSTED"))
		await expect(r.exits.settle(t, { sender: SENDER, demo: false }, on)).rejects.toMatchObject({ code: "SIGNER_UNTRUSTED" })
		await expect(r.exits.settleBatch([t], { sender: SENDER, demo: false }, on)).rejects.toMatchObject({ code: "SIGNER_UNTRUSTED" })
		expect(asked).toEqual(["check", "settle", "check", "batch", "check", "check"])
		expect(settleWallet).toHaveBeenCalledTimes(2)
	})

	// Fails if a collect the policy refused reads as anything but that refusal, alone or in a Collect all.
	test("a collect the policy refused reads as its refusal, alone or in a batch", async () => {
		const r = rig([40n])
		const t = { kind: "ragequit", token: TOKEN, payee: PAYEE, amount: 25n, label: LABEL, l2TxHash: L2_TX, messageIndexInTx: 0 } as const
		const on = bindL1Send(() => r.ctx, SENDER, 31337)
		const refused = new BridgeClientError("RPC_FAILED", { source: "S2_EXPIRED" })
		r.client.settle.mockRejectedValueOnce(refused)
		r.client.settleBatch.mockRejectedValueOnce(refused)
		await expect(r.exits.settle(t, { sender: SENDER, demo: false }, on)).rejects.toMatchObject({ code: "COLLECT_REFUSED" })
		await expect(r.exits.settleBatch([t], { sender: SENDER, demo: false }, on)).rejects.toMatchObject({ code: "COLLECT_REFUSED" })
	})
})
