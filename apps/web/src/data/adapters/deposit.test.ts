import { type BridgeClient, ERC20_ABI, type openBridgeSession } from "@pp/bridge-core"
import { PoolClientError, type PreparedDeposit } from "@pp/pool-client"
import {
	type Address,
	decodeFunctionData,
	encodeFunctionData,
	type Hash,
	type Hex,
	isAddressEqual,
	parseAbi,
	TransactionReceiptNotFoundError,
	toHex,
	UserRejectedRequestError,
} from "viem"
import { describe, expect, test, vi } from "vitest"
import type { DepositTarget, StackManifestJson } from "../../build/target"
import { codeOf, ProviderError } from "../errors"
import type { DepositIntent, DepositPort } from "../ports"
import { type DepositDeps, depositPort, depositTerms } from "./deposit"
import { stackL1 } from "./l1"
import { depositPlans } from "../../test-utils/deposit-plans"
import { type SessionDeps, stackSessions } from "./session"

const OWNER: Address = "0x00000000000000000000000000000000000000A1"
const TOKEN: Address = "0x0000000000000000000000000000000000000005"
const ENTRYPOINT: Address = "0x0000000000000000000000000000000000000002"
const VAULT: Address = "0x0000000000000000000000000000000000000001"
const PORTAL: Address = "0x0000000000000000000000000000000000000007"
const OTHER: Address = "0x00000000000000000000000000000000000000b2"
const COMMITMENT = 77n
const BLOCK: Hash = `0x${"b1".repeat(32)}`
/** The head block the reading node names when Start again pins its reads. */
const HEAD: Hash = `0x${"c1".repeat(32)}`
const NEXT: Hash = `0x${"c2".repeat(32)}`
const SIDE: Hash = `0x${"c3".repeat(32)}`
const DEPOSIT_DATA: Hex = "0xdead"
const MINT = parseAbi(["function mint(address to, uint256 amount)"])

/** Fee 1%, minimum 10, so a deposit of 1,000 debits 1,010. */
const CONFIG = { enabled: true, minAmount: 10n, vettingFeeBPS: 100n, maxRelayFee: 0n }

/**
 * What the wallet or the chain does with the next send; `speed-up` mines the same call under another hash, `cancel` a
 * self-transfer, and `behind` mines it in a block the reading node does not serve within the read client's retries, or
 * holds off its canonical chain: its latest state lacks the effect.
 */
type Wallet = "mine" | "revert" | "no-effect" | "cancel" | "speed-up" | "no-receipt" | "reject" | "lose" | "behind"

const approve = (amount: bigint) => encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [ENTRYPOINT, amount] })

/** One chain, and the sends any port over it makes. */
function chain(o: { balance?: bigint; allowance?: bigint; vault?: Address; config?: typeof CONFIG; underlying?: Address } = {}) {
	/** The plan reads at block 8 and every step mines at block 9; `head` is the block the reading node names as its latest. */
	const state = {
		balance: o.balance ?? 0n,
		allowance: o.allowance ?? 0n,
		commitments: new Map<bigint, bigint>(),
		head: 9n,
		/** The allowance a read below block 9 sees: from before this run's approvals. */
		before: o.allowance ?? 0n,
		/** Below block 8, the plan's, no allowance had been set yet. */
		earlier: 0n,
		/** The last block the reading node holds; a read naming a later one throws. */
		servesTo: undefined as bigint | undefined,
		/** An allowance another tab or app sets in a block after the steps', which a read below `from` does not see. */
		later: undefined as { from: bigint; allowance: bigint } | undefined,
		/** The owner's transaction count at the head block, and the one the node answers at "pending". */
		mined: 0,
		pending: 0,
		/** The head hashes the node names in turn, then HEAD (NEXT is one block higher); a count must be pinned to the one it named last. */
		heads: [] as Hash[],
		named: HEAD,
	}
	const sent: { to: Address; data: Hex }[] = []
	const wallets: Wallet[] = []
	const pending = new Map<Hash, { to: Address; data: Hex; wallet: Wallet }>()
	let behind = false
	const apply = (to: Address, data: Hex) => {
		if (isAddressEqual(to, ENTRYPOINT)) {
			state.commitments.set(COMMITMENT, 1n)
			state.balance -= 1_010n
			state.allowance -= 1_010n
			return
		}
		const { functionName, args } = decodeFunctionData({ abi: [...ERC20_ABI, ...MINT], data })
		if (functionName === "mint") state.balance += args[1] as bigint
		if (functionName === "approve") state.allowance = args[1] as bigint
	}
	const allowanceAt = (blockNumber?: bigint) => {
		if (blockNumber !== undefined && blockNumber < 8n) return state.earlier
		if (blockNumber !== undefined && blockNumber < 9n) return state.before
		const later = state.later !== undefined && (blockNumber === undefined || blockNumber >= state.later.from)
		return later ? (state.later?.allowance as bigint) : state.allowance
	}
	/** The owner's count at "pending", "latest", a block number (the deposit's nonce reads), or pinned to the head named last. */
	const txCount = (at: unknown): number => {
		if (at === "pending") return state.pending
		if (at === "latest") return state.mined
		if (typeof at === "string") {
			if (state.servesTo !== undefined && BigInt(at) > state.servesTo) throw new Error("header not found")
			return state.mined
		}
		if ((at as { blockHash?: Hash } | undefined)?.blockHash !== state.named) throw new Error("unpinned count")
		return state.mined
	}
	const reads = {
		/** What viem's `getBlockNumber` can answer from a head request already in flight: the steps' block. */
		getBlockNumber: vi.fn(async () => 9n),
		request: vi.fn(async ({ method, params }: { method: string; params?: readonly unknown[] }) => {
			if (method === "eth_blockNumber") return toHex(state.head)
			if (method === "eth_getBlockByNumber") {
				state.named = state.heads.shift() ?? HEAD
				return { hash: state.named, number: toHex(state.named === NEXT ? state.head + 1n : state.head) }
			}
			if (method !== "eth_getTransactionCount") throw new Error(`unexpected ${method}`)
			return toHex(txCount(params?.[1]))
		}),
		readContract: vi.fn(
			async ({
				functionName,
				args,
				blockHash,
				blockNumber,
			}: {
				functionName: string
				args?: readonly unknown[]
				blockHash?: Hash
				blockNumber?: bigint
			}) => {
				if (behind && blockHash !== undefined) throw new Error("block not found")
				if (state.servesTo !== undefined && blockNumber !== undefined && blockNumber > state.servesTo)
					throw new Error("header not found")
				const answers: Record<string, () => unknown> = {
					poolVault: () => o.vault ?? VAULT,
					assets: () => o.config ?? CONFIG,
					underlying: () => o.underlying ?? TOKEN,
					balanceOf: () => state.balance,
					allowance: () => allowanceAt(blockNumber),
					commitments: () => state.commitments.get(args?.[0] as bigint) ?? 0n,
				}
				return (answers[functionName] as () => unknown)()
			},
		),
		getTransactionReceipt: vi.fn(async ({ hash }: { hash: Hash }): Promise<{ blockHash: Hash }> => {
			throw new TransactionReceiptNotFoundError({ hash })
		}),
		waitForTransactionReceipt: vi.fn(async ({ hash }: { hash: Hash }) => {
			const p = pending.get(hash)
			if (!p || p.wallet === "no-receipt") throw new Error("timed out")
			if (p.wallet === "mine" || p.wallet === "speed-up") apply(p.to, p.data)
			if (p.wallet === "behind") behind = true
			const replaced = p.wallet === "cancel" || p.wallet === "speed-up"
			return {
				status: p.wallet === "revert" ? "reverted" : "success",
				blockNumber: 9n,
				blockHash: BLOCK,
				transactionHash: replaced ? `0x${"e".repeat(64)}` : hash,
			}
		}),
	}
	const sendTransaction = vi.fn()
	const settleWallet = vi.fn((_from: unknown, guard: () => void) => ({
		chain: { id: 31337 },
		sendTransaction: sendTransaction.mockImplementation(async ({ to, data }: { to: Address; data: Hex }) => {
			guard()
			const wallet = wallets.shift() ?? "mine"
			if (wallet === "reject") throw new ProviderError(4001, "User rejected the request.")
			if (wallet === "lose") throw new Error("the wallet's connection dropped")
			sent.push({ to, data })
			const hash = `0x${sent.length.toString(16).padStart(64, "0")}` as Hash
			pending.set(hash, { to, data, wallet })
			return hash
		}),
	}))
	/** pool-client's checked deposit: approvals that leave the allowance as it reads it at block 8 at exactly the debit. */
	const prepareDeposit = vi.fn(async (value: bigint): Promise<PreparedDeposit> => {
		const debit = value + (value * CONFIG.vettingFeeBPS) / 10_000n
		const amounts = state.allowance === debit ? [] : state.allowance === 0n ? [debit] : [0n, debit]
		const calls = [
			...amounts.map((a) => ({ kind: "approve" as const, from: OWNER, to: TOKEN, data: approve(a), value: 0n as const })),
			{ kind: "deposit" as const, from: OWNER, to: ENTRYPOINT, data: DEPOSIT_DATA, value: 0n as const },
		]
		return { value, fee: debit - value, debit, asset: TOKEN, readAt: 8n, commitment: COMMITMENT, label: 5n, calls }
	})
	let open = true
	const port = (over: Partial<DepositDeps> = {}): DepositPort =>
		depositPort({
			owner: OWNER,
			pool: { prepareDeposit },
			reads: reads as unknown as DepositDeps["reads"],
			l1: { settleWallet } as unknown as DepositDeps["l1"],
			timing: { receiptTimeoutMs: 1_000, pollingIntervalMs: 10 },
			manifest: { asset: TOKEN, entrypoint: ENTRYPOINT, poolVault: VAULT, portal: PORTAL },
			terms: { token: TOKEN, maxValue: 5_000n, listCaps: null },
			open: () => open,
			...over,
		})
	return { state, sent, wallets, reads, sendTransaction, prepareDeposit, port, close: () => (open = false) }
}

const refusal = (p: Promise<unknown>) => p.then(() => "resolved", codeOf)

/** Runs every step in order, stopping at the first that does not end done. */
async function runAll(port: DepositPort, intent: DepositIntent, handoff = () => {}) {
	const outcomes = []
	for (const s of intent.steps) {
		const out = await port.run(intent.id, s.id, handoff)
		outcomes.push(out.status)
		if (out.status !== "done") break
	}
	return outcomes
}

describe("the deposit port", () => {
	test("refuses an amount out of bounds before any wallet call, and a non-positive or non-bigint one before any read", async () => {
		const c = chain()
		const port = c.port()
		for (const value of [0n, -1n, 1.5 as unknown as bigint]) expect(await refusal(port.quote(value))).toBe("DEPOSIT_AMOUNT_INVALID")
		expect(await refusal(port.prepare(5_001n))).toBe("DEPOSIT_ABOVE_MAXIMUM")
		expect(c.reads.readContract).not.toHaveBeenCalled()
		// Each call starts when the loop reaches it: one started early can reject before it is awaited, unhandled.
		for (const p of [() => port.quote(9n), () => port.prepare(9n)]) expect(await refusal(p())).toBe("DEPOSIT_BELOW_MINIMUM")
		// A file with no bound caps nothing here; the entrypoint's minimum still holds.
		expect((await c.port({ terms: { token: TOKEN, maxValue: null, listCaps: null } }).quote(1_000_000n)).fee).toBe(10_000n)
		expect([c.prepareDeposit.mock.calls.length, c.sendTransaction.mock.calls.length]).toEqual([0, 0])
	})

	test.each([
		[
			"the session's pool asset is not the build's token",
			{ manifest: { asset: OTHER, entrypoint: ENTRYPOINT, poolVault: VAULT, portal: PORTAL } },
			{},
		],
		["the entrypoint names another vault", {}, { vault: OTHER }],
		["the entrypoint does not take the token", {}, { config: { ...CONFIG, enabled: false } }],
		["the portal carries another token", {}, { underlying: OTHER }],
	] as const)("refuses when %s, before proving or sending", async (_, over, onChain) => {
		const c = chain(onChain)
		const port = c.port(over)
		for (const p of [() => port.quote(1_000n), () => port.prepare(1_000n)]) expect(await refusal(p())).toBe("DEPOSIT_ASSET_MISMATCH")
		expect([c.prepareDeposit.mock.calls.length, c.sendTransaction.mock.calls.length]).toEqual([0, 0])
	})

	test("mints only the shortfall, approves as prepared (a standing allowance above the debit reset first), and deposits last, each done once the chain shows it", async () => {
		for (const { start, steps } of depositPlans(1_000n, 1_010n)) {
			const c = chain(start)
			const port = c.port()
			expect(await port.quote(1_000n)).toEqual({
				value: 1_000n,
				fee: 10n,
				debit: 1_010n,
				balance: start.balance,
				shortfall: start.balance < 1_010n ? 1_010n - start.balance : 0n,
			})
			const intent = await port.prepare(1_000n)
			expect(intent.steps.map((s) => [s.kind, s.amount])).toEqual(steps)
			expect(await runAll(port, intent)).toEqual(steps.map(() => "done"))
			expect(c.sent.at(-1)).toEqual({ to: ENTRYPOINT, data: DEPOSIT_DATA })
			expect(c.state.commitments.get(COMMITMENT)).toBe(1n)
			// The deposit pulls exactly the debit the approvals left, so no allowance stays standing.
			expect(c.state.allowance).toBe(0n)
			// Each step's effect is read in its receipt's block, by hash, as canonical.
			const pinned = c.reads.readContract.mock.calls.map(([q]) => q as { blockHash?: Hash; requireCanonical?: boolean })
			expect(pinned.filter((q) => q.blockHash !== undefined)).toEqual(
				steps.map(() => expect.objectContaining({ blockHash: BLOCK, requireCanonical: true })),
			)
		}
		const c = chain({ balance: 10n })
		const port = c.port()
		await runAll(port, await port.prepare(1_000n))
		// The mint goes to the build's token, for the owner, for exactly the shortfall.
		expect(c.sent[0]).toEqual({ to: TOKEN, data: encodeFunctionData({ abi: MINT, functionName: "mint", args: [OWNER, 1_000n] }) })
	})

	test("refuses, before the wallet is asked, a step out of sequence, another intent's, another session's or one already running", async () => {
		const c = chain()
		const [port, other] = [c.port(), c.port()]
		const a = await port.prepare(1_000n)
		const b = await port.prepare(1_000n)
		const handoff = vi.fn()
		const [first, second] = a.steps as [DepositIntent["steps"][0], DepositIntent["steps"][0]]
		expect(await refusal(port.run(a.id, second.id, handoff))).toBe("DEPOSIT_STEP_REFUSED")
		expect(await refusal(port.run(b.id, first.id, handoff))).toBe("DEPOSIT_STEP_REFUSED")
		expect(await refusal(other.run(a.id, first.id, handoff))).toBe("DEPOSIT_STEP_REFUSED")
		expect(await refusal(port.run("not-an-intent", first.id, handoff))).toBe("DEPOSIT_STEP_REFUSED")
		expect([handoff.mock.calls.length, c.sendTransaction.mock.calls.length]).toEqual([0, 0])
		// A refusal leaves the intent as it was: its next step still runs, once.
		const running = port.run(a.id, first.id, handoff)
		expect(await refusal(port.run(a.id, first.id, handoff))).toBe("DEPOSIT_STEP_REFUSED")
		expect((await running).status).toBe("done")
		expect(c.sendTransaction).toHaveBeenCalledTimes(1)
		// A returned step is a copy: a done step's id stays spent though the page rewrites the next step to carry it.
		const next = second.id
		;(second as { id: string }).id = first.id
		expect(await refusal(port.run(a.id, first.id, handoff))).toBe("DEPOSIT_STEP_REFUSED")
		expect((await port.run(a.id, next, handoff)).status).toBe("done")
	})

	test.each([
		["mined and reverted", "revert", { status: "failed", code: "DEPOSIT_STEP_REVERTED" }],
		["mined without its effect", "no-effect", { status: "failed", code: "DEPOSIT_EFFECT_FAILED" }],
		["replaced by a transaction that did something else", "cancel", { status: "failed", code: "DEPOSIT_STEP_REPLACED" }],
		["unconfirmed within the wait", "no-receipt", { status: "uncertain", txHash: `0x${"1".padStart(64, "0")}` }],
		["mined in a block the reading node never serves", "behind", { status: "uncertain", txHash: `0x${"1".padStart(64, "0")}` }],
		["lost past the handoff", "lose", { status: "uncertain" }],
	] as const)("a step %s ends the intent and is never sent again", async (_, wallet, outcome) => {
		const c = chain()
		const port = c.port()
		const intent = await port.prepare(1_000n)
		const [mint, next] = intent.steps as [DepositIntent["steps"][0], DepositIntent["steps"][0]]
		c.wallets.push(wallet)
		expect(await port.run(intent.id, mint.id, () => {})).toMatchObject(outcome)
		for (const id of [mint.id, next.id]) expect(await refusal(port.run(intent.id, id, () => {}))).toBe("DEPOSIT_STEP_REFUSED")
		expect(c.sendTransaction).toHaveBeenCalledTimes(1)
	})

	test.each([
		[-32000, "insufficient funds for gas * price + value"],
		[-32000, "nonce too low"],
		[-32000, "already known"],
		[-32000, "replacement transaction underpriced"],
		[-32000, "the node is unhappy"],
		[-32602, "invalid params"],
	])(
		"a mint or deposit the wallet fails with %i %j, through the guard and viem, ends uncertain after one send",
		async (code, message) => {
			for (const [o, kind] of [
				[{}, "mint"],
				[{ balance: 1_010n, allowance: 1_010n }, "deposit"],
			] as const) {
				const asked: string[] = []
				const injected = {
					async request({ method }: { method: string }) {
						if (method === "eth_chainId") return "0x7a69"
						asked.push(method)
						throw Object.assign(new Error(message), { code })
					},
				}
				const c = chain(o)
				const port = c.port({ l1: stackL1({ l1ChainId: 31337, l1RpcUrl: "http://127.0.0.1:8545" }, injected) })
				const intent = await port.prepare(1_000n)
				const first = intent.steps[0] as DepositIntent["steps"][0]
				expect(first.kind).toBe(kind)
				expect(await port.run(intent.id, first.id, () => {}), kind).toMatchObject({ status: "uncertain" })
				expect(asked, kind).toEqual(["eth_sendTransaction"])
			}
		},
	)

	test("a wallet's no nested under another failure past the handoff, as a relay may report it, ends uncertain", async () => {
		const injected = {
			async request({ method }: { method: string }) {
				if (method === "eth_chainId") return "0x7a69"
				throw Object.assign(new Error("relay failed"), { code: -32000, cause: new UserRejectedRequestError(new Error("no")) })
			},
		}
		const c = chain()
		const port = c.port({ l1: stackL1({ l1ChainId: 31337, l1RpcUrl: "http://127.0.0.1:8545" }, injected) })
		const intent = await port.prepare(1_000n)
		const mint = intent.steps[0] as DepositIntent["steps"][0]
		expect(await port.run(intent.id, mint.id, () => {})).toMatchObject({ status: "uncertain" })
	})

	test("accepts a replacement only when the chain shows the step's effect, as registration does", async () => {
		const c = chain()
		const port = c.port()
		const intent = await port.prepare(1_000n)
		c.wallets.push("speed-up")
		expect(await runAll(port, intent)).toEqual(["done", "done", "done"])
	})

	test("throws, ending the intent, only while nothing can be out: the handoff's refusal and the wallet's no", async () => {
		const c = chain()
		const port = c.port()
		const changed = new Error("the wallet context changed")
		const a = await port.prepare(1_000n)
		const refuse = () => {
			throw changed
		}
		expect(await port.run(a.id, a.steps[0]?.id as string, refuse).catch((e: unknown) => e)).toBe(changed)
		expect(c.sendTransaction).toHaveBeenCalledTimes(1)
		expect(c.sent).toEqual([])
		const b = await port.prepare(1_000n)
		c.wallets.push("reject")
		expect(await port.run(b.id, b.steps[0]?.id as string, () => {}).catch((e: unknown) => (e as ProviderError).code)).toBe(4001)
		for (const i of [a, b]) expect(await refusal(port.run(i.id, i.steps[0]?.id as string, () => {}))).toBe("DEPOSIT_STEP_REFUSED")
		c.close()
		expect(await refusal(port.quote(1_000n))).toBe("SESSION_CLOSED")
	})

	test("sends the deposit step only while the allowance is still exactly the debit, read at a head of its own and no earlier than the last step's block", async () => {
		// A node whose head is behind the approvals' block answers from before them; the read names their block instead.
		const lagging = chain({ balance: 2_000n })
		lagging.state.head = 8n
		const port = lagging.port()
		expect(await runAll(port, await port.prepare(1_000n))).toEqual(["done", "done"])
		const pre = lagging.reads.readContract.mock.calls.map(([q]) => q as { functionName: string; blockNumber?: bigint })
		expect(pre.filter((q) => q.functionName === "allowance" && q.blockNumber !== undefined)).toEqual([
			expect.objectContaining({ blockNumber: 9n }),
		])
		// Raised or lowered by another tab or app in a block after the approvals', or standing at the debit and changed
		// before the only step. The node's head names that block while a head request in flight still names the steps'
		// block; the read follows the node's head.
		const starts = [{ balance: 2_000n }, { balance: 2_000n, allowance: 1_010n }]
		for (const [start, changed] of starts.flatMap((s) => [5_000n, 1_011n, 1_009n, 0n].map((a) => [s, a] as const))) {
			const c = chain(start)
			const p = c.port()
			const intent = await p.prepare(1_000n)
			const steps = intent.steps.slice(0, -1)
			for (const s of steps) expect((await p.run(intent.id, s.id, () => {})).status).toBe("done")
			c.state.head = 10n
			c.state.later = { from: 10n, allowance: changed }
			const last = intent.steps.at(-1)?.id as string
			expect(await refusal(p.run(intent.id, last, () => {})), `${steps.length} ${changed}`).toBe("DEPOSIT_ALLOWANCE_CHANGED")
			expect(c.sent.map((x) => x.to)).not.toContain(ENTRYPOINT)
			expect(await refusal(p.run(intent.id, last, () => {}))).toBe("DEPOSIT_STEP_REFUSED")
		}
	})

	test("rereads the allowance no lower than the block the plan read it at, so a lagging node cannot refuse an honest deposit", async () => {
		// The standing allowance is the debit, so the plan has no approval; a node at block 7 still holds none.
		const lagging = chain({ balance: 2_000n, allowance: 1_010n })
		lagging.state.head = 7n
		const port = lagging.port()
		const intent = await port.prepare(1_000n)
		expect(intent.steps.map((s) => s.kind)).toEqual(["deposit"])
		expect(await runAll(port, intent)).toEqual(["done"])
		const reads = lagging.reads.readContract.mock.calls.map(([q]) => q as { functionName: string; blockNumber?: bigint })
		expect(reads.filter((q) => q.functionName === "allowance" && q.blockNumber !== undefined)).toEqual([
			expect.objectContaining({ blockNumber: 8n }),
		])
		// A node that cannot serve the plan's block yet fails the read: nothing is sent, and no allowance change is claimed.
		const behind = chain({ balance: 2_000n, allowance: 1_010n })
		behind.state.head = 7n
		behind.state.servesTo = 7n
		const p = behind.port()
		const only = await p.prepare(1_000n)
		await expect(p.run(only.id, only.steps[0]?.id as string, () => {})).rejects.toThrow("header not found")
		expect(behind.sendTransaction).not.toHaveBeenCalled()
	})

	test("reads the deposit's nonce right before its handoff, never below the last step's block nor the pending count, and a failed read sends nothing", async () => {
		// One approval, then the deposit; the node's head lags the approval's block, and its pending count lags the approval.
		const c = chain({ balance: 2_000n })
		Object.assign(c.state, { mined: 1, pending: 0, head: 8n })
		const port = c.port()
		const intent = await port.prepare(1_000n)
		expect(intent.steps.map((s) => s.kind)).toEqual(["approve", "deposit"])
		c.wallets.push("mine", "lose")
		expect(await runAll(port, intent)).toEqual(["done", "uncertain"])
		expect(c.reads.request.mock.calls.map(([q]) => q).filter((q) => q.method === "eth_getTransactionCount")).toEqual([
			{ method: "eth_getTransactionCount", params: [OWNER, "pending"] },
			{ method: "eth_getTransactionCount", params: [OWNER, toHex(9n)] },
			{ method: "eth_getTransactionCount", params: [OWNER, "latest"] },
			{ method: "eth_getTransactionCount", params: [OWNER, toHex(9n)] },
		])
		// Read from the pending count alone, the mined approval would now pass for a transaction at the deposit's nonce.
		c.state.pending = 1
		expect(await port.seek(intent.id)).toBe("unmined")

		// A transaction from the account pending at the read: the deposit queues behind it, so that one mined alone uses nothing of the deposit's.
		const busy = chain({ balance: 2_000n, allowance: 1_010n })
		Object.assign(busy.state, { mined: 1, pending: 2 })
		const queued = busy.port()
		const behind = await queued.prepare(1_000n)
		busy.wallets.push("lose")
		expect(await runAll(queued, behind)).toEqual(["uncertain"])
		busy.state.mined = 2
		expect(await queued.seek(behind.id)).toBe("unmined")

		const failing = chain({ balance: 2_000n, allowance: 1_010n })
		const real = failing.reads.request.getMockImplementation() as typeof failing.reads.request
		failing.reads.request.mockImplementation(async (q) => {
			if (q.method === "eth_getTransactionCount") throw new Error("socket closed")
			return real(q)
		})
		const p = failing.port()
		const only = await p.prepare(1_000n)
		await expect(p.run(only.id, only.steps[0]?.id as string, () => {})).rejects.toThrow("socket closed")
		expect(failing.sendTransaction).not.toHaveBeenCalled()
	})

	test("a transaction of the owner mined while the wallet's prompt is open raises the deposit's nonce; a failed read then keeps it", async () => {
		const c = chain({ balance: 2_000n, allowance: 1_010n })
		Object.assign(c.state, { mined: 1, pending: 1 })
		const port = c.port()
		const intent = await port.prepare(1_000n)
		c.wallets.push("lose")
		// An EIP-7702 authorization, or a send from another device, mined during the prompt: the deposit signs at the next nonce.
		const prompt = () => void Object.assign(c.state, { mined: 2, pending: 2 })
		expect(await runAll(port, intent, prompt)).toEqual(["uncertain"])
		expect(await port.seek(intent.id)).toBe("unmined")
		Object.assign(c.state, { mined: 3, pending: 3 })
		expect(await port.seek(intent.id)).toBe("absent")

		// The same once the wallet returned a hash whose receipt never came.
		const hashed = chain({ balance: 2_000n, allowance: 1_010n })
		Object.assign(hashed.state, { mined: 1, pending: 1 })
		const withHash = hashed.port()
		const sent = await withHash.prepare(1_000n)
		hashed.wallets.push("no-receipt")
		expect(await runAll(withHash, sent, () => void Object.assign(hashed.state, { mined: 2, pending: 2 }))).toEqual(["uncertain"])
		expect(await withHash.seek(sent.id)).toBe("unmined")

		// The same when the head read at the answer lags the block that mined it: the latest count still has it.
		const lagging = chain({ balance: 2_000n, allowance: 1_010n })
		Object.assign(lagging.state, { mined: 1, pending: 1 })
		let prompted = false
		const current = lagging.reads.request.getMockImplementation() as typeof lagging.reads.request
		lagging.reads.request.mockImplementation(async (q) => {
			const at = q.params?.[1]
			const atBlock = q.method === "eth_getTransactionCount" && typeof at === "string" && at.startsWith("0x")
			return prompted && atBlock ? toHex(1) : current(q)
		})
		const behindHead = lagging.port()
		const queued = await behindHead.prepare(1_000n)
		lagging.wallets.push("lose")
		const mid = () => {
			prompted = true
			Object.assign(lagging.state, { mined: 2, pending: 2 })
		}
		expect(await runAll(behindHead, queued, mid)).toEqual(["uncertain"])
		expect(await behindHead.seek(queued.id)).toBe("unmined")

		const failing = chain({ balance: 2_000n, allowance: 1_010n })
		const real = failing.reads.request.getMockImplementation() as typeof failing.reads.request
		let counted = 0
		failing.reads.request.mockImplementation(async (q) => {
			const atBlock = q.method === "eth_getTransactionCount" && q.params?.[1] !== "pending"
			if (atBlock && counted++ > 0) throw new Error("socket closed")
			return real(q)
		})
		const p = failing.port()
		const only = await p.prepare(1_000n)
		failing.wallets.push("lose")
		expect(await runAll(p, only)).toEqual(["uncertain"])
	})

	test("reads the deposit's nonce never below a block an earlier read of the run, or an earlier run of the page, reached", async () => {
		const counts = (c: ReturnType<typeof chain>) =>
			c.reads.request.mock.calls.flatMap(([q]) =>
				q.method === "eth_getTransactionCount" && q.params?.[1] !== "latest" ? [q.params?.[1]] : [],
			)
		// The allowance check meets a backend at block 10, the nonce read one still at 9.
		const split = chain({ balance: 2_000n, allowance: 1_010n })
		const heads = [10n, 9n]
		const real = split.reads.request.getMockImplementation() as typeof split.reads.request
		split.reads.request.mockImplementation(async (q) => (q.method === "eth_blockNumber" ? toHex(heads.shift() ?? 9n) : real(q)))
		const one = split.port()
		const only = await one.prepare(1_000n)
		split.wallets.push("lose")
		await runAll(one, only)
		expect(counts(split)).toEqual(["pending", toHex(10n), toHex(10n)])

		// The approval of a run whose deposit the wallet refused mined at block 9; the next run's plan reads at 8.
		const c = chain({ balance: 2_000n })
		Object.assign(c.state, { head: 8n })
		const port = c.port()
		const first = await port.prepare(1_000n)
		c.wallets.push("mine", "reject")
		await expect(runAll(port, first)).rejects.toThrow("User rejected")
		c.reads.request.mockClear()
		const second = await port.prepare(1_000n)
		expect(second.steps.map((s) => s.kind)).toEqual(["deposit"])
		c.wallets.push("lose")
		expect(await runAll(port, second)).toEqual(["uncertain"])
		expect(counts(c)).toEqual(["pending", toHex(9n), toHex(9n)])

		// A run whose nonce read met block 11 before the wallet refused: the next run never reads below it.
		const moved = chain({ balance: 2_000n, allowance: 1_010n })
		const tips = [10n, 11n]
		const base = moved.reads.request.getMockImplementation() as typeof moved.reads.request
		moved.reads.request.mockImplementation(async (q) => (q.method === "eth_blockNumber" ? toHex(tips.shift() ?? 10n) : base(q)))
		const again = moved.port()
		const refused = await again.prepare(1_000n)
		moved.wallets.push("reject")
		await expect(runAll(again, refused)).rejects.toThrow("User rejected")
		moved.reads.request.mockClear()
		const next = await again.prepare(1_000n)
		moved.wallets.push("lose")
		expect(await runAll(again, next)).toEqual(["uncertain"])
		expect(counts(moved)).toEqual(["pending", toHex(11n), toHex(11n)])
	})

	test.each([
		["a deposit that reverted at block 9", "revert"],
		["a look for a lost deposit at block 9", "seek"],
		["a receipt read for a deposit at block 9", "landed"],
		["an allowance check at block 9 that refused", "allowance"],
	] as const)("after %s, the page's next deposit never reads below that block", async (_name, source) => {
		const c = chain({ balance: 2_000n, allowance: 1_010n })
		Object.assign(c.state, { head: 8n })
		const port = c.port()
		const first = await port.prepare(1_000n)
		if (source === "revert") c.wallets.push("revert")
		if (source === "allowance") Object.assign(c.state, { head: 9n, later: { from: 9n, allowance: 0n } })
		if (source === "seek" || source === "landed") c.wallets.push("lose")
		await runAll(port, first).catch(() => "refused")
		if (source === "seek") {
			c.state.heads = [NEXT]
			expect(await port.seek(first.id)).toBe("unmined")
		}
		if (source === "landed") {
			c.reads.getTransactionReceipt.mockResolvedValueOnce({ blockHash: BLOCK, blockNumber: 9n } as { blockHash: Hash })
			expect(await port.landed(first.id, `0x${"ab".repeat(32)}`)).toBe(false)
		}
		Object.assign(c.state, { head: 8n, later: undefined })
		c.reads.request.mockClear()
		const next = await port.prepare(1_000n)
		c.wallets.push("lose")
		expect(await runAll(port, next)).toEqual(["uncertain"])
		const counts = c.reads.request.mock.calls.flatMap(([q]) =>
			q.method === "eth_getTransactionCount" && q.params?.[1] !== "latest" ? [q.params?.[1]] : [],
		)
		expect(counts).toEqual(["pending", toHex(9n), toHex(9n)])
	})

	test("refuses, as hardening, approvals other than none, the debit, or a zero reset then the debit", async () => {
		const c = chain({ balance: 2_000n })
		const port = c.port()
		const good = await c.prepareDeposit(1_000n)
		const deposit = good.calls.at(-1)
		const call = (amount: bigint) => ({ kind: "approve" as const, from: OWNER, to: TOKEN, data: approve(amount), value: 0n as const })
		for (const amounts of [
			[2n ** 256n - 1n],
			[0n, 2n ** 256n - 1n],
			[1_010n, 1_010n],
			[1_010n, 0n],
			[0n],
			[0n, 5n],
			[5n, 1_010n],
			[0n, 0n, 1_010n],
		]) {
			c.prepareDeposit.mockResolvedValueOnce({ ...good, calls: [...amounts.map(call), deposit as never] })
			expect(await refusal(port.prepare(1_000n)), amounts.join()).toBe("DEPOSIT_CHECK_FAILED")
		}
		expect(c.sendTransaction).not.toHaveBeenCalled()
	})

	test("reads at one pinned head block whether an unconfirmed deposit's note is in the vault, only for an intent it prepared", async () => {
		// The standing allowance is the debit, so each plan is the deposit alone.
		const c = chain({ balance: 5_000n, allowance: 1_010n })
		const port = c.port()
		const intent = await port.prepare(1_000n)
		expect(intent.steps.map((s) => s.kind)).toEqual(["deposit"])
		c.wallets.push("no-receipt")
		expect(await runAll(port, intent)).toEqual(["uncertain"])
		// Nothing waits, but no mined transaction has used the deposit's nonce: it can still land.
		expect(await port.seek(intent.id)).toBe("unmined")
		c.state.mined = c.state.pending = 1
		expect(await port.seek(intent.id)).toBe("absent")
		c.state.commitments.set(COMMITMENT, 1n)
		expect(await port.seek(intent.id)).toBe("landed")
		expect(c.reads.readContract.mock.lastCall?.[0]).toMatchObject({
			address: VAULT,
			functionName: "commitments",
			args: [COMMITMENT],
			blockHash: HEAD,
			requireCanonical: true,
		})
		const own = 78n
		c.prepareDeposit.mockResolvedValueOnce({ ...(await c.prepareDeposit(1_000n)), commitment: own })
		const lost = await port.prepare(1_000n)
		expect(lost.steps.map((s) => s.kind)).toEqual(["deposit"])
		c.state.commitments.clear()
		c.wallets.push("lose")
		expect(await runAll(port, lost)).toEqual(["uncertain"])
		expect(await port.seek(lost.id)).toBe("unmined")
		c.state.mined = c.state.pending = 2
		expect(await port.seek(lost.id)).toBe("absent")
		c.state.commitments.set(own, 1n)
		expect(await port.seek(lost.id)).toBe("landed")
		for (const p of [() => port.seek("unknown"), () => c.port().seek(intent.id), () => c.port().landed(intent.id, BLOCK)])
			expect(await refusal(p())).toBe("DEPOSIT_STEP_REFUSED")
		c.close()
		expect(await refusal(port.seek(intent.id))).toBe("SESSION_CLOSED")
		expect(c.sent).toHaveLength(1)
	})

	test("reads waiting while the endpoint's pending count is above the owner's count at the pinned block, and cannot tell below it", async () => {
		const c = chain({ balance: 5_000n, allowance: 1_010n })
		const port = c.port()
		const intent = await port.prepare(1_000n)
		c.wallets.push("lose")
		expect(await runAll(port, intent)).toEqual(["uncertain"])
		c.state.mined = 4
		c.state.pending = 5
		c.reads.request.mockClear()
		expect(await port.seek(intent.id)).toBe("waiting")
		// The mined count is pinned to the vault's block, and the pending count read after both.
		expect(c.reads.request.mock.calls.map(([q]) => q)).toEqual([
			{ method: "eth_getBlockByNumber", params: ["latest", false] },
			{ method: "eth_getTransactionCount", params: [OWNER, { blockHash: HEAD, requireCanonical: true }] },
			{ method: "eth_getTransactionCount", params: [OWNER, "pending"] },
		])
		expect(c.reads.readContract.mock.lastCall?.[0]).toMatchObject({ functionName: "commitments", blockHash: HEAD })
		// The deposit in the pool wins over any other transaction still waiting.
		c.state.commitments.set(COMMITMENT, 1n)
		expect(await port.seek(intent.id)).toBe("landed")
		c.state.commitments.clear()
		c.state.pending = 4
		expect(await port.seek(intent.id)).toBe("absent")
		// Only a node behind the pinned block counts fewer pending than mined there.
		c.state.pending = 3
		expect(await refusal(port.seek(intent.id))).toBe("RPC_FAILED")
		// A node without the pinned block throws instead of answering from before it.
		c.reads.readContract.mockRejectedValueOnce(new Error("block not found"))
		await expect(port.seek(intent.id)).rejects.toThrow("block not found")
		c.reads.request.mockResolvedValueOnce(null as never)
		expect(await refusal(port.seek(intent.id))).toBe("RPC_FAILED")
		// The one send is the lost deposit's.
		expect(c.sendTransaction).toHaveBeenCalledTimes(1)
	})

	test("reads absent only while the head stays put through the pending count, reading once more at a new head", async () => {
		const c = chain({ balance: 5_000n, allowance: 1_010n })
		const port = c.port()
		const intent = await port.prepare(1_000n)
		c.wallets.push("lose")
		expect(await runAll(port, intent)).toEqual(["uncertain"])
		c.state.mined = c.state.pending = 1
		c.reads.request.mockClear()
		expect(await port.seek(intent.id)).toBe("absent")
		expect(c.reads.request.mock.calls.map(([q]) => q.method)).toEqual([
			"eth_getBlockByNumber",
			"eth_getTransactionCount",
			"eth_getTransactionCount",
			"eth_getBlockByNumber",
		])
		// The deposit is mined in the block after HEAD while the counts are read.
		c.reads.readContract.mockImplementation(async ({ functionName, blockHash }) =>
			functionName === "commitments" && blockHash === NEXT ? 1n : 0n,
		)
		c.state.heads = [HEAD, NEXT]
		expect(await port.seek(intent.id)).toBe("landed")
		c.state.heads = [HEAD, NEXT, NEXT]
		c.reads.readContract.mockResolvedValue(0n)
		expect(await port.seek(intent.id)).toBe("absent")
		// A block replaced at the same height is read again too, at the new hash: there it holds the deposit.
		c.state.heads = [HEAD, SIDE, SIDE]
		expect(await port.seek(intent.id)).toBe("absent")
		c.reads.readContract.mockImplementation(async ({ functionName, blockHash }) =>
			functionName === "commitments" && blockHash === SIDE ? 1n : 0n,
		)
		c.state.heads = [HEAD, SIDE]
		expect(await port.seek(intent.id)).toBe("landed")
		c.reads.readContract.mockResolvedValue(0n)
		c.state.heads = [HEAD, NEXT, HEAD]
		expect(await refusal(port.seek(intent.id))).toBe("RPC_FAILED")
		// A lower head is a node behind the first, which may not have the block that holds the deposit.
		c.state.heads = [NEXT, HEAD]
		expect(await refusal(port.seek(intent.id))).toBe("RPC_FAILED")
		expect(c.sendTransaction).toHaveBeenCalledTimes(1)
	})

	test("reads a mined deposit's note at its receipt's block, and rejects from a node without that receipt", async () => {
		const c = chain({ balance: 5_000n, allowance: 1_010n })
		const port = c.port()
		const intent = await port.prepare(1_000n)
		expect(intent.steps.map((s) => s.kind)).toEqual(["deposit"])
		c.wallets.push("no-receipt")
		expect(await runAll(port, intent)).toEqual(["uncertain"])
		const hash: Hash = `0x${"1".padStart(64, "0")}`
		// The node's latest state is a block behind the receipt's.
		c.reads.readContract.mockImplementation(async ({ functionName, blockHash }) =>
			functionName === "commitments" && blockHash === BLOCK ? 1n : 0n,
		)
		c.reads.getTransactionReceipt.mockResolvedValueOnce({ blockHash: BLOCK })
		expect(await port.landed(intent.id, hash)).toBe(true)
		expect(c.reads.getTransactionReceipt).toHaveBeenLastCalledWith({ hash })
		expect(c.reads.readContract.mock.lastCall?.[0]).toMatchObject({
			functionName: "commitments",
			blockHash: BLOCK,
			requireCanonical: true,
		})
		await expect(port.landed(intent.id, hash)).rejects.toBeInstanceOf(TransactionReceiptNotFoundError)
		expect(c.sent).toHaveLength(1)
	})

	test("maps pool-client's refusals to the page's codes", async () => {
		const c = chain()
		c.prepareDeposit.mockRejectedValueOnce(new PoolClientError("ARTIFACT_MISMATCH", "x"))
		c.prepareDeposit.mockRejectedValueOnce(new PoolClientError("DEPOSIT_CHECK_FAILED", "x"))
		const port = c.port()
		expect([await refusal(port.prepare(1_000n)), await refusal(port.prepare(1_000n))]).toEqual([
			"PROVING_FILES_FAILED",
			"DEPOSIT_CHECK_FAILED",
		])
	})

	test("refuses a prepared call it cannot read as checked, a malformed address or an unknown selector, before any send", async () => {
		const c = chain()
		const port = c.port()
		const good = await c.prepareDeposit(1_000n)
		const [approval, deposit] = good.calls
		expect([approval?.kind, deposit?.kind]).toEqual(["approve", "deposit"])
		for (const bad of [{ to: "0x05" }, { from: "not an address" }, { data: "0xdeadbeef" }]) {
			c.prepareDeposit.mockResolvedValueOnce({ ...good, calls: [{ ...approval, ...bad } as never, deposit as never] })
			expect(await refusal(port.prepare(1_000n)), JSON.stringify(bad)).toBe("DEPOSIT_CHECK_FAILED")
		}
		expect(c.sendTransaction).not.toHaveBeenCalled()
	})
})

describe("the session's deposit", () => {
	const A20 = (n: string) => `0x${n.repeat(20)}`
	const MANIFEST: StackManifestJson = {
		version: 1,
		chainId: 31337,
		l1Rpc: "http://127.0.0.1:8545",
		aztecNode: "http://127.0.0.1:8080",
		pool: {
			poolVault: A20("01"),
			entrypoint: A20("02"),
			aspRegistry: A20("03"),
			keystore: A20("04"),
			asset: A20("05"),
			deployBlock: "12",
			aspApiUrl: "http://127.0.0.1:8600",
		},
		bridge: {
			factory: A20("06"),
			portal: A20("07"),
			hub: `0x${"08".repeat(32)}`,
			token: `0x${"09".repeat(32)}`,
			registry: `0x${"0a".repeat(32)}`,
			deployBlock: "34",
			decimals: 6,
			nameWord: "0x0054657374000000000000000000000000000000000000000000000000000000",
			symbolWord: "0x0054535400000000000000000000000000000000000000000000000000000000",
		},
	}

	const open = (deposit: SessionDeps["deposit"]) =>
		stackSessions({
			manifest: MANIFEST,
			deposit,
			reads: {} as SessionDeps["reads"],
			prover: {} as SessionDeps["prover"],
			artifacts: { kind: "gateway", urls: ["http://127.0.0.1:5173"] },
			l1: {} as SessionDeps["l1"],
			aztec: {} as SessionDeps["aztec"],
			storage: {} as SessionDeps["storage"],
			open: (async () => ({ l1Address: OWNER, pool: {} })) as unknown as typeof openBridgeSession,
			checkPool: async () => {},
			client: {} as BridgeClient,
		}).open({ owner: OWNER, sign: async () => `0x${"5a".repeat(65)}` })

	test("exists only where the build carries a deposit, as an operator's pool never does", async () => {
		const refusedAs = (f: () => unknown) => {
			try {
				f()
				return "parsed"
			} catch (err) {
				return codeOf(err) ?? String(err)
			}
		}
		expect((await open(null)).deposit).toBeUndefined()
		const caps = { valueCap: "5000", labelCap: 3 }
		const port = (await open({ token: MANIFEST.pool.asset, maxValue: "1000", listCaps: caps })).deposit
		expect([port?.token.toLowerCase(), port?.maxValue, port?.listCaps]).toEqual([
			MANIFEST.pool.asset,
			1_000n,
			{ valueCap: 5_000n, labelCap: 3 },
		])
		expect((await open({ token: MANIFEST.pool.asset, maxValue: null, listCaps: null })).deposit?.listCaps).toBeNull()
		for (const bad of [
			{ token: "0x05", maxValue: null, listCaps: null },
			{ token: MANIFEST.pool.asset, maxValue: "0", listCaps: null },
			{ token: MANIFEST.pool.asset, maxValue: "1e3", listCaps: null },
			{ token: MANIFEST.pool.asset, maxValue: "1000", listCaps: { ...caps, valueCap: "0" } },
			{ token: MANIFEST.pool.asset, maxValue: "1000", listCaps: { ...caps, labelCap: 0 } },
			{ token: MANIFEST.pool.asset, maxValue: "1000", listCaps: { ...caps, labelCap: 1.5 } },
			// The list bounds a deposit and the approved total together, so it never names one without the other.
			{ token: MANIFEST.pool.asset, maxValue: null, listCaps: caps },
			// No deposit it approves carries more than the total it approves.
			{ token: MANIFEST.pool.asset, maxValue: "5001", listCaps: caps },
			{ token: MANIFEST.pool.asset, maxValue: 1000, listCaps: null },
			{ token: MANIFEST.pool.asset, maxValue: "1000", listCaps: { ...caps, valueCap: 5000 } },
			{ token: MANIFEST.pool.asset, maxValue: "1000" },
		] as unknown as DepositTarget[])
			expect(
				refusedAs(() => depositTerms(bad)),
				JSON.stringify(bad),
			).toBe("DEPLOYMENT_MISMATCH")
	})
})
