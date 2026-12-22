import { afterAll, expect, test } from "bun:test"
import {
	type Address,
	createPublicClient,
	custom,
	type EncodeEventTopicsReturnType,
	encodeAbiParameters,
	encodeEventTopics,
	type Hex,
	InsufficientFundsError,
	keccak256,
	padHex,
	type PublicClient,
	parseAbiItem,
	parseTransaction,
	toHex,
	type WalletClient,
} from "viem"
import { SENDER, type StubAnswer, stub } from "../send-path.fixtures.ts"
import { type JournalEntry, SendPath, SendPathError } from "../send-path.ts"
import { type ApproverOptions, createApprover, planAssociationSet } from "./approver.ts"
import type { Labels } from "./labels.ts"

const addr = (n: number): Address => padHex(toHex(n), { size: 20 })
const hash = (n: number): Hex => padHex(toHex(n), { size: 32 })
const [ENTRYPOINT, POOL, REGISTRY, ASSET] = [addr(1), addr(2), addr(3), addr(4)]
const ENTRYPOINT_DEPOSITED = parseAbiItem(
	"event Deposited(address indexed _asset, address indexed _depositor, uint256 _value, uint256 _fee)",
)
const VAULT_DEPOSITED = parseAbiItem(
	"event Deposited(uint256 outputCommitment, address indexed asset, uint256 depositedValue, address indexed caller)",
)
const LABEL_REGISTERED = parseAbiItem("event LabelRegistered(bytes _ciphertext)")
const uints = (...v: bigint[]) =>
	encodeAbiParameters(
		v.map(() => ({ type: "uint256" })),
		v,
	)

/**
 * One deposit transaction by `depositor`, whose commitment the fake labels read as its label; `twice`
 * makes it a transaction with two entrypoint deposits.
 */
function deposit(n: number, depositor: Address, o: { value?: bigint; block?: number; twice?: boolean } = {}) {
	const tx = hash(n)
	// Every topic here is a single value: each event's indexed arguments are all given.
	const log = (address: Address, topics: EncodeEventTopicsReturnType, data: Hex) => ({
		address,
		topics: topics as Hex[],
		data,
		transactionHash: tx,
		blockNumber: toHex(o.block ?? 1),
	})
	const entry = log(
		ENTRYPOINT,
		encodeEventTopics({ abi: [ENTRYPOINT_DEPOSITED], args: { _asset: ASSET, _depositor: depositor } }),
		uints(o.value ?? 1n, 0n),
	)
	const entries = o.twice ? [entry, { ...entry }] : [entry]
	const vault = log(POOL, encodeEventTopics({ abi: [VAULT_DEPOSITED], args: { asset: ASSET, caller: ENTRYPOINT } }), uints(BigInt(n), 1n))
	const label = log(REGISTRY, encodeEventTopics({ abi: [LABEL_REGISTERED] }), encodeAbiParameters([{ type: "bytes" }], ["0x01"]))
	return { tx, entries, logs: [...entries, vault, label] }
}

type Call = { method: string; params?: unknown[] }
type LogQuery = { topics?: (Hex | Hex[] | null)[]; fromBlock: Hex; toBlock: Hex }

/**
 * Sepolia's fee history as it stood on 5 December at 01:00Z, the base fee at 88,000 wei and every block
 * full at 10,000-wei tips, while the endpoint suggested a 2-wei tip.
 */
/** Twenty full blocks at 10,000-wei tips under next base fee `base`. */
const feeHistory = (base: bigint) => ({
	oldestBlock: "0x1",
	baseFeePerGas: Array(21).fill(toHex(base)),
	gasUsedRatio: Array(20).fill(1),
	reward: Array(20).fill([toHex(10_000)]),
})

/**
 * A node that filters `eth_getLogs` by block range and by topic as a real one does: null or an empty
 * list matches anything, a list any member. `eth_call` answers `latestRoot`, default 0; a receipt is
 * `o.receipt`'s answer when it gives one (null: not found), a pending transaction `o.pending`'s, the
 * postman's mined count `o.mined`'s, the next base fee `o.base` (default 88,000 wei); every request is
 * pushed to `o.calls`.
 */
function fakeClient(
	deposits: ReturnType<typeof deposit>[],
	o: {
		head?: () => number
		latestRoot?: () => bigint
		calls?: Call[]
		receipt?: (hash: Hex) => Error | object | null | undefined
		pending?: (hash: Hex) => object | undefined
		mined?: () => number
		base?: bigint
	} = {},
): PublicClient {
	const matches = (want: Hex | Hex[] | null | undefined, got: Hex | null | undefined) =>
		want == null ||
		(Array.isArray(want)
			? want.length === 0 || want.some((w) => w.toLowerCase() === got?.toLowerCase())
			: want.toLowerCase() === got?.toLowerCase())
	const answers: Record<string, (params?: unknown[]) => unknown> = {
		eth_chainId: () => "0xaa36a7",
		eth_blockNumber: () => toHex(o.head?.() ?? 1),
		eth_getLogs: (p) => logsOf(p?.[0] as LogQuery),
		eth_getTransactionReceipt: (p) => receiptOf(p?.[0] as Hex),
		eth_call: () => uints(o.latestRoot?.() ?? 0n),
		eth_getTransactionByHash: (p) => o.pending?.(p?.[0] as Hex) ?? null,
		eth_getTransactionCount: () => toHex(o.mined?.() ?? 0),
		eth_getBlockByNumber: () => ({
			number: toHex(o.head?.() ?? 1),
			hash: hash(7),
			timestamp: "0x1",
			baseFeePerGas: "0x1",
			transactions: [],
		}),
		eth_maxPriorityFeePerGas: () => "0x2",
		eth_feeHistory: () => feeHistory(o.base ?? 88_000n),
	}
	const request = async ({ method, params }: Call) => {
		o.calls?.push({ method, params })
		const answer = answers[method]
		if (!answer) throw new Error(`unserved: ${method}`)
		return answer(params)
	}
	const logsOf = (q: LogQuery) => {
		const inRange = (b: Hex) => BigInt(b) >= BigInt(q.fromBlock) && BigInt(b) <= BigInt(q.toBlock)
		return deposits
			.flatMap((d) => d.entries)
			.filter((l) => inRange(l.blockNumber) && (q.topics ?? []).every((t, i) => matches(t, l.topics[i])))
	}
	const receiptOf = (hash: Hex) => {
		const landed = o.receipt?.(hash)
		if (landed instanceof Error) throw landed
		const d = deposits.find((x) => x.tx === hash)
		return landed !== undefined ? landed : { transactionHash: hash, status: "0x1", blockNumber: "0x1", logs: d?.logs ?? [] }
	}
	return createPublicClient({ transport: custom({ request }), pollingInterval: 10, cacheTime: 0 }) as PublicClient
}

const labels: Labels = { publicKey: "0x", labelOf: (_c, commitment) => commitment, leafOf: (l) => l, rootOf: async (l) => BigInt(l.length) }
const wallet = { writeContract: async () => hash(99) } as unknown as WalletClient as never
/** A send path as the approver sees it: post `hash(99 + n)` admitted at nonce `12 + n`, and no other, each release and re-send logged. */
const sendPath = () => {
	const released: Hex[] = []
	const resent: Hex[] = []
	const resend = async (h: Hex) => {
		resent.push(h)
		return h
	}
	return {
		released,
		resent,
		path: {
			nonceOf: (h: Hex) => (BigInt(h) >= 99n ? Number(BigInt(h)) - 87 : undefined),
			reprice: (h: Hex) => void released.push(h),
			resend,
		},
	}
}
const { path } = sendPath()
const deployment = { aspRegistry: REGISTRY, pool: POOL, entrypoint: ENTRYPOINT, deployBlock: 1n }

test("approves the deposits of every listed owner and no other depositor's, and refuses an empty list", async () => {
	const [a, b, stranger] = [addr(10), addr(11), addr(12)]
	const client = fakeClient([deposit(1, a), deposit(2, stranger), deposit(3, b)])
	const approver = createApprover({ client, wallet, path, labels, owners: [a, b], deployment, log: () => {} })
	await approver.tick()
	expect(approver.approved()).toEqual([1n, 3n])
	expect(() => createApprover({ client, wallet, path, labels, owners: [] as never, deployment, log: () => {} })).toThrow(
		"at least one owner",
	)
})

const [OWNER, POSTMAN] = [addr(10), addr(5)]
const stranger = (n: number) => addr(100 + n)
const receiptsOf = (calls: Call[]) =>
	calls.filter((c) => c.method === "eth_getTransactionReceipt").map((c) => Number(BigInt(c.params?.[0] as Hex)))
const policy = (o: Partial<{ maxValue: bigint; valueCap: bigint; labelCap: number; postWindowMs: number }> = {}) => ({
	asset: ASSET,
	maxValue: 100n,
	valueCap: 1_000n,
	labelCap: 10,
	postWindowMs: 0,
	...o,
})

test("approves a stranger, and past the label cap reads only the owners' deposits, still approving theirs", async () => {
	const calls: Call[] = []
	// Block 1500 is past the first 1,000-block window, so the cap reached in that window switches the filter.
	const deposits = [deposit(1, stranger(1)), deposit(2, OWNER, { block: 1500 }), deposit(3, stranger(3), { block: 1500 })]
	const client = fakeClient(deposits, { head: () => 1500, calls })
	const lines: string[] = []
	const anyDepositor = policy({ labelCap: 1 })
	const approver = createApprover({
		client,
		wallet,
		path,
		labels,
		owners: [OWNER],
		anyDepositor,
		deployment,
		log: (l) => lines.push(l),
	})
	await approver.tick()
	expect(approver.approved()).toEqual([1n, 2n])
	expect(receiptsOf(calls).filter((n) => n < 99)).toEqual([1, 2])
	const depositorTopics = calls
		.filter((c) => c.method === "eth_getLogs")
		.map((c) => (c.params as [{ topics: unknown[] }])[0].topics[2] ?? null)
	expect(depositorTopics).toEqual([null, [padHex(OWNER, { size: 32 })]])
	expect(lines.filter((l) => l.includes("label cap 1 reached"))).toHaveLength(1)
})

test("caps count queued labels and value, and skip a deposit from its log while a later smaller one fits", async () => {
	const calls: Call[] = []
	let head = 1
	let time = 0
	const deposits = [
		deposit(1, stranger(1), { value: 50n }),
		deposit(2, stranger(2), { value: 51n, block: 2 }),
		deposit(3, stranger(3), { value: 45n, block: 2 }),
		deposit(4, stranger(4), { value: 40n, block: 2 }),
		deposit(5, stranger(5), { value: 1n, block: 2 }),
	]
	const client = fakeClient(deposits, { head: () => head, calls })
	const lines: string[] = []
	let writes = 0
	const failing = {
		account: { address: POSTMAN },
		writeContract: async () => (++writes === 1 ? Promise.reject(new Error("boom")) : hash(99)),
	}
	const anyDepositor = policy({ maxValue: 50n, valueCap: 91n, labelCap: 2, postWindowMs: 60_000 })
	const o = { client, wallet: failing as never, path, labels, owners: [], anyDepositor, deployment, log: (l: string) => lines.push(l) }
	const approver = createApprover({ ...o, now: () => time })
	// The first post fails, so deposit 1 stays queued while block 2 is read.
	expect(await approver.tick().catch((e: Error) => e.message)).toBe("boom")
	head = 2
	await approver.tick()
	expect([approver.approved(), receiptsOf(calls)]).toEqual([[], [1, 4]])
	expect(lines.filter((l) => l.includes("not approved"))).toEqual([
		`deposit ${hash(2)} not approved: its value 51 is above the 50 a deposit may carry`,
		`deposit ${hash(3)} not approved: it would take the approved value past 91`,
		`deposit ${hash(5)} not approved: the label cap 2 is reached`,
	])
	time = 60_000
	await approver.tick()
	expect(approver.approved()).toEqual([1n, 4n])
})

test("posts at most once a window, counting a failed attempt, logs post_unpaid once a window, and holds scanned() meanwhile", async () => {
	let head = 1
	let time = 0
	const client = fakeClient([deposit(1, stranger(1)), deposit(2, stranger(2), { block: 2 })], { head: () => head })
	const lines: string[] = []
	let unpaid = true
	let writes = 0
	const postman = {
		account: { address: POSTMAN },
		writeContract: async () => {
			writes++
			if (unpaid) throw new Error("sending failed", { cause: new InsufficientFundsError() })
			return hash(99)
		},
	}
	const anyDepositor = policy({ postWindowMs: 60_000 })
	const o = {
		client,
		wallet: postman as never,
		path,
		labels,
		owners: [OWNER],
		anyDepositor,
		deployment,
		log: (l: string) => lines.push(l),
	}
	const approver = createApprover({ ...o, now: () => time })
	const at = async (t: number) => {
		time = t
		return approver.tick().then(
			() => "ok",
			() => "failed",
		)
	}
	expect(await at(0)).toBe("failed")
	head = 2
	expect([await at(30_000), writes, approver.scanned()]).toEqual(["ok", 1, 0n])
	expect([await at(60_000), writes]).toEqual(["failed", 2])
	unpaid = false
	expect([await at(90_000), writes, approver.approved()]).toEqual(["ok", 2, []])
	expect([await at(120_000), writes, approver.approved(), approver.scanned()]).toEqual(["ok", 3, [1n, 2n], 2n])
	expect(lines.filter((l) => l.includes("post_unpaid"))).toEqual([
		`post_unpaid ${POSTMAN}: the postman cannot pay for the root post over 1 labels`,
		`post_unpaid ${POSTMAN}: the postman cannot pay for the root post over 2 labels`,
	])
})

test("a post the registry already holds sends nothing and leaves the window open for the next deposit", async () => {
	let head = 1
	let writes = 0
	// One label is already posted, as after a restart on a synced pool: the fake root is the set's size.
	const client = fakeClient([deposit(1, stranger(1)), deposit(2, stranger(2), { block: 2 })], { head: () => head, latestRoot: () => 1n })
	const postman = {
		account: { address: POSTMAN },
		writeContract: async () => {
			writes++
			return hash(99)
		},
	}
	const anyDepositor = policy({ postWindowMs: 60_000 })
	const approver = createApprover({
		client,
		wallet: postman as never,
		path,
		labels,
		owners: [],
		anyDepositor,
		deployment,
		log: () => {},
		now: () => 0,
	})
	await approver.tick()
	expect([writes, approver.approved()]).toEqual([0, [1n]])
	head = 2
	await approver.tick()
	expect([writes, approver.approved()]).toEqual([1, [1n, 2n]])
})

test("the window runs from the write, not from the slow hashing before it", async () => {
	let head = 1
	let time = 0
	let writes = 0
	const client = fakeClient([deposit(1, stranger(1)), deposit(2, stranger(2), { block: 2 })], { head: () => head })
	// Hashing the set takes 20 s, so the first write goes out at 20 s.
	const slow: Labels = {
		...labels,
		rootOf: async (l) => {
			time += 20_000
			return BigInt(l.length)
		},
	}
	const postman = {
		account: { address: POSTMAN },
		writeContract: async () => {
			writes++
			return hash(99)
		},
	}
	const anyDepositor = policy({ postWindowMs: 60_000 })
	const o = { client, wallet: postman as never, path, labels: slow, owners: [], anyDepositor, deployment, log: () => {} }
	const approver = createApprover({ ...o, now: () => time })
	await approver.tick()
	head = 2
	time = 70_000
	await approver.tick()
	expect(writes).toBe(1)
	time = 80_000
	await approver.tick()
	expect([writes, approver.approved()]).toEqual([2, [1n, 2n]])
})

type Write = { args: readonly unknown[]; nonce?: number; maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint }
/** A postman whose writes are logged and answered `hash(99)`, `hash(100)`, …, in turn. */
const loggingPostman = (fail?: (w: Write) => Error | undefined) => {
	const writes: Write[] = []
	const failed: Write[] = []
	const postman = {
		account: { address: POSTMAN },
		writeContract: async (w: Write) => {
			const err = fail?.(w)
			if (!err) return hash(99 + writes.push(w) - 1)
			failed.push(w)
			throw err
		},
	}
	return { writes, failed, postman: postman as never }
}

test("prices a root post from the blocks' tips, not the endpoint's 2-wei suggestion, under twice the base fee", async () => {
	const { writes, postman } = loggingPostman()
	const client = fakeClient([deposit(1, OWNER)])
	await createApprover({ client, wallet: postman, path, labels, owners: [OWNER], deployment, log: () => {} }).tick()
	// The blocks pay 10,000 wei, under the 1,000,000-wei floor.
	expect(writes.map(({ maxFeePerGas, maxPriorityFeePerGas }) => [maxFeePerGas, maxPriorityFeePerGas])).toEqual([
		[2n * 88_000n + 1_000_000n, 1_000_000n],
	])
})

/**
 * A postman whose first post, `hash(99)` at nonce 12, is never seen to land within `receiptTimeoutMs`, then
 * the deposits a tick later; `mined` is its mined count and `latestRoot` the registry's.
 */
function strandedRig(o: { mined: () => number; latestRoot?: () => bigint; fail?: (w: Write) => Error | undefined }) {
	let head = 1
	const { writes, failed, postman } = loggingPostman(o.fail)
	const { released, path } = sendPath()
	const lines: string[] = []
	const receipt = (h: Hex) => (h === hash(99) ? null : undefined)
	const pending = (h: Hex) =>
		h === hash(99) ? { hash: h, nonce: "0xc", blockNumber: null, from: POSTMAN, to: REGISTRY, input: "0x" } : undefined
	const deposits = [deposit(1, OWNER), deposit(2, OWNER, { block: 2 })]
	const client = fakeClient(deposits, { head: () => head, receipt, pending, ...o })
	const approver = createApprover({
		client,
		wallet: postman,
		path,
		labels,
		owners: [OWNER],
		deployment,
		log: (l) => lines.push(l),
		receiptTimeoutMs: 50,
	})
	const grow = () => {
		head = 2
	}
	const fees = (w: Write) => [w.args[0], w.nonce, w.maxFeePerGas, w.maxPriorityFeePerGas]
	return { approver, writes, failed, released, lines, grow, fees }
}

/** An endpoint's error that viem neither retries nor reads as not found. */
const rpcError = (message: string) => Object.assign(new Error(message), { code: -32000 })

test("sends a post whose wait ran out of time again at its nonce, outbidding it, and posts the grown set only after", async () => {
	// The first repricing's write fails, as a send the path refuses does: nothing is admitted.
	let refusals = 0
	const fail = (w: Write) => (w.nonce === 12 && refusals++ === 0 ? rpcError("the send path refused it") : undefined)
	const { approver, writes, failed, released, lines, grow, fees } = strandedRig({ mined: () => 12, fail })
	expect(await approver.tick().catch((e: Error) => e.name)).toBe("WaitForTransactionReceiptTimeoutError")
	grow()
	expect(await approver.tick().catch((e: Error) => e.message)).toBe("the send path refused it")
	await approver.tick()
	// Tried again at the same price, not a higher one: a write that was not admitted raises nothing to beat.
	expect(failed.map(fees)).toEqual(writes.map(fees).slice(1, 2))
	// The recovered set is served at once; the grown one waits for the next tick.
	expect([writes.length, approver.approved(), approver.root(), released]).toEqual([2, [1n], 1n, [hash(99), hash(99)]])
	await approver.tick()
	const first = [1_176_000n, 1_000_000n]
	// Strictly above every fee tried at nonce 12: 1.25 times the first post's, plus 1 wei.
	expect(writes.map(fees)).toEqual([
		[1n, undefined, ...first],
		[1n, 12, 1_470_001n, 1_250_001n],
		[2n, undefined, ...first],
	])
	expect([approver.approved(), approver.root()]).toEqual([[1n, 2n], 2n])
	expect(lines.filter((l) => l.startsWith("root "))).toEqual([
		`root 1 posted in ${hash(100)} over 1 labels, in place of ${hash(99)} at nonce 12`,
		`root 2 posted in ${hash(101)} over 2 labels`,
	])
})

test("sends nothing again for a stranded post whose nonce was mined, serving its set if the registry holds its root", async () => {
	let mined = 12
	let reads = 0
	// The registry's root read fails once just after the nonce is mined: the post stays stranded, its set unserved.
	const latestRoot = () => {
		if (mined === 12) return 0n
		if (reads++ === 0) throw rpcError("call failed")
		return 1n
	}
	const { approver, writes, released, grow, fees } = strandedRig({ mined: () => mined, latestRoot })
	await approver.tick().catch(() => {})
	mined = 13
	grow()
	expect(await approver.tick().catch((e: Error) => e.name)).toBe("ContractFunctionExecutionError")
	expect([approver.approved(), approver.root()]).toEqual([[], 0n])
	await approver.tick()
	expect([writes.length, approver.approved(), approver.root(), released]).toEqual([1, [1n], 1n, []])
	await approver.tick()
	expect([writes.map(fees).map((w) => w.slice(0, 2)), approver.approved()]).toEqual([
		[
			[1n, undefined],
			[2n, undefined],
		],
		[1n, 2n],
	])
})

/**
 * A postman whose first `outs.length` writes end as the send path ends a send that ran out of budget at
 * nonce 12, each with its entry's hash, out or not; the writes after are admitted as `hash(99)` on.
 */
function budgetPostman(outs: { hash: Hex; mayBeOut: boolean }[]) {
	const writes: Write[] = []
	const postman = {
		account: { address: POSTMAN },
		writeContract: async (w: Write) => {
			writes.push(w)
			const out = outs.shift()
			if (!out) return hash(99)
			const tx = { hash: out.hash, nonce: 12, sender: POSTMAN }
			throw new Error("the send failed", {
				cause: new SendPathError("budget", "not admitted", tx, undefined, undefined, out.mayBeOut),
			})
		},
	}
	const fees = (w: Write) => [w.nonce, w.maxFeePerGas, w.maxPriorityFeePerGas]
	return { writes, fees, postman: postman as never }
}

test("posts afresh after sends of which no attempt may have left, however many, rather than outbid them to the cap", async () => {
	// An outage in which every attempt is refused: 35 ticks, past the 30 that 1.25-fold bumps take from 1,176,000 wei to 1 gwei.
	const { writes, fees, postman } = budgetPostman(Array.from({ length: 35 }, (_, i) => ({ hash: hash(i + 200), mayBeOut: false })))
	const { released, path } = sendPath()
	const client = fakeClient([deposit(1, OWNER)], { mined: () => 12 })
	const o: ApproverOptions = { client, wallet: postman, path, labels, owners: [OWNER], deployment, log: () => {}, receiptTimeoutMs: 50 }
	const approver = createApprover(o)
	const failures: string[] = []
	for (let i = 0; i < 35; i++)
		failures.push(
			await approver.tick().then(
				() => "posted",
				(e: Error) => e.message,
			),
		)
	await approver.tick()
	expect([new Set(failures), released, approver.approved()]).toEqual([new Set(["the send failed"]), [], [1n]])
	expect(new Set(writes.map(fees).map(String))).toEqual(new Set([String([undefined, 1_176_000n, 1_000_000n])]))
})

test("waits out a post that may be out before it outbids it, so an outage raises the fee once a receipt wait, not once a tick", async () => {
	// A send endpoint answering 503 while the read endpoint is healthy: every send may be out, and nothing is mined.
	const { writes, fees, postman } = budgetPostman(Array.from({ length: 4 }, (_, i) => ({ hash: hash(i + 97), mayBeOut: true })))
	const { path } = sendPath()
	// The deposit's receipt reads as usual; no post's receipt is ever found.
	const client = fakeClient([deposit(1, OWNER)], { mined: () => 12, receipt: (h) => (BigInt(h) >= 97n ? null : undefined) })
	const o: ApproverOptions = { client, wallet: postman, path, labels, owners: [OWNER], deployment, log: () => {}, receiptTimeoutMs: 50 }
	const approver = createApprover(o)
	const ends: string[] = []
	for (let i = 0; i < 4; i++)
		ends.push(
			await approver.tick().then(
				() => "posted",
				(e: Error) => (e.name === "WaitForTransactionReceiptTimeoutError" ? "waited" : e.message),
			),
		)
	expect(ends).toEqual(["the send failed", "waited", "the send failed", "waited"])
	expect(writes.map(fees)).toEqual([
		[undefined, 1_176_000n, 1_000_000n],
		[12, 1_470_001n, 1_250_001n],
	])
})

test("raises nothing for a repricing answered final, so a spike or a missing top-up does not hold the next above the cap", async () => {
	// The first post is admitted and never mined; its repricing at a 419.5 Mwei base fee is refused for funds.
	const fo = { mined: () => 12, base: 88_000n, receipt: (h: Hex) => (h === hash(99) ? null : undefined) }
	const writes: Write[] = []
	const postman = {
		account: { address: POSTMAN },
		writeContract: async (w: Write) => {
			writes.push(w)
			if (writes.length !== 2) return writes.length === 1 ? hash(99) : hash(100)
			const tx = { hash: hash(98), nonce: 12, sender: POSTMAN }
			throw new Error("the send failed", { cause: new SendPathError("final", "insufficient funds", tx, undefined, undefined, true) })
		},
	}
	const { resent, path } = sendPath()
	const o: ApproverOptions = {
		client: fakeClient([deposit(1, OWNER)], fo),
		wallet: postman as never,
		path,
		labels,
		owners: [OWNER],
		deployment,
		log: () => {},
		receiptTimeoutMs: 50,
	}
	const approver = createApprover(o)
	expect(await approver.tick().catch((e: Error) => e.name)).toBe("WaitForTransactionReceiptTimeoutError")
	fo.base = 419_500_000n
	expect(await approver.tick().catch((e: Error) => e.message)).toBe("the send failed")
	// Topped up, and the base fee back at 50 Mwei: the next repricing outbids only the first post.
	fo.base = 50_000_000n
	await approver.tick()
	const fees = (w: Write) => [w.nonce, w.maxFeePerGas, w.maxPriorityFeePerGas]
	expect(writes.map(fees)).toEqual([
		[undefined, 1_176_000n, 1_000_000n],
		[12, 840_000_000n, 1_250_001n],
		[12, 101_000_000n, 1_250_001n],
	])
	expect([resent, approver.root()]).toEqual([[], 1n])
})

/**
 * The approver over the real send path and loopback endpoints: `answer` answers each send, every send
 * admitted is a receipt once `mines` says so, `journal` is the send log, and `node.base` the next base fee.
 */
function realPathRig(o: {
	answer: (raw: Hex) => StubAnswer
	mines?: (h: Hex, nth: number) => boolean
	journal?: (e: JournalEntry) => void
}) {
	const [read, send] = [stub(), stub()]
	const admitted: Hex[] = []
	send.set((m, q) => {
		if (m !== "eth_sendRawTransaction") return { result: null }
		const a = o.answer(q[0] as Hex)
		if (a.result !== undefined) admitted.push(keccak256(q[0] as Hex))
		return a
	})
	const real = new SendPath({
		readUrl: read.url,
		sendUrl: send.url,
		chainId: 11155111,
		senders: [SENDER.address],
		budgetMs: 2_000,
		attemptTimeoutMs: 1_000,
		delayMs: 10,
		visibilityMs: 60_000,
		...(o.journal && { journal: o.journal }),
	})
	// Signs what the approver writes, as its wallet does, and hands it to the path; gas is not estimated here.
	const postman = {
		account: { address: SENDER.address },
		writeContract: async (w: Write) =>
			real.send(
				await SENDER.signTransaction({
					chainId: 11155111,
					type: "eip1559",
					nonce: w.nonce ?? 12,
					gas: 100_000n,
					maxFeePerGas: w.maxFeePerGas,
					maxPriorityFeePerGas: w.maxPriorityFeePerGas,
					to: REGISTRY,
					data: toHex(w.args[0] as bigint, { size: 32 }),
				}),
			),
	}
	const mined = (h: Hex) => h === hash(1) || (admitted.includes(h) && (o.mines?.(h, admitted.indexOf(h)) ?? true))
	const node = { mined: () => 12, receipt: (h: Hex) => (mined(h) ? undefined : null), base: 88_000n }
	const approver = createApprover({
		client: fakeClient([deposit(1, OWNER)], node),
		wallet: postman as never,
		path: real,
		labels,
		owners: [OWNER],
		deployment,
		log: () => {},
		receiptTimeoutMs: 50,
	})
	const stop = () => {
		real.close()
		read.stop()
		send.stop()
	}
	return {
		approver,
		node,
		sends: () => send.sends().length,
		fees: () => send.sends().map((r) => parseTransaction(r as Hex).maxFeePerGas),
		stop,
	}
}

test("lands a first post the send path refused as unpaid once the postman is topped up, without a restart", async () => {
	let funded = false
	const unpaid = { error: { code: -32000, message: "insufficient funds for gas * price + value" } }
	const rig = realPathRig({ answer: (raw) => (funded ? { result: keccak256(raw) } : unpaid) })
	try {
		expect(await rig.approver.tick().catch((e: Error) => e.message)).toMatch(/insufficient funds/)
		funded = true
		for (let i = 0; i < 3 && rig.approver.root() === 0n; i++) await rig.approver.tick().catch(() => {})
		expect([rig.approver.root(), rig.sends()]).toEqual([1n, 2])
	} finally {
		rig.stop()
	}
})

test("posts at the same nonce without a restart once the send log takes entries again after refusing a post's first", async () => {
	let full = true
	const rig = realPathRig({
		answer: (raw) => ({ result: keccak256(raw) }),
		journal: (e) => {
			if (full && e.event === "attempt 1: sending") throw new Error("ENOSPC: no space left on device")
		},
	})
	try {
		expect(await rig.approver.tick().catch((e: Error) => e.message)).toMatch(/no space left on device/)
		full = false
		// The base fee moved, so the next post is other bytes at nonce 12, which the first never took.
		rig.node.base = 90_000n
		await rig.approver.tick()
		expect([rig.approver.root(), rig.sends()]).toEqual([1n, 1])
	} finally {
		rig.stop()
	}
})

test("waits for a post an endpoint took though the send log refused its answer, then reprices the one holding its nonce", async () => {
	// Every answer goes unlogged; only the third send mines, so the first two are each waited out and repriced.
	const rig = realPathRig({
		answer: (raw) => ({ result: keccak256(raw) }),
		mines: (_, nth) => nth >= 2,
		journal: (e) => {
			if (e.event === "attempt 1: admitted") throw new Error("EIO: i/o error, write")
		},
	})
	try {
		const ends: string[] = []
		for (let i = 0; i < 6; i++)
			ends.push(
				await rig.approver.tick().then(
					() => "posted",
					(e: Error) => (e.name === "WaitForTransactionReceiptTimeoutError" ? "waited" : (e as SendPathError).kind),
				),
			)
		// Each send that went out unlogged gets its receipt wait, sending nothing, before the next reprices it.
		expect([ends, rig.approver.root(), rig.sends()]).toEqual([["journal", "waited", "journal", "waited", "journal", "posted"], 1n, 3])
	} finally {
		rig.stop()
	}
})

test.each([
	["its answer", /^attempt 1: final/],
	["the lookup after it", /^lookup: not found$/],
])(
	"raises nothing for a repricing answered final when the send log refused the line of %s, so a top-up lets the next out",
	async (_, line) => {
		// The first post is admitted and never mined; its repricing at a 419.5 Mwei base fee is refused for funds.
		let sent = 0
		let refused = false
		const unpaid = { error: { code: -32000, message: "insufficient funds for gas * price + value" } }
		const rig = realPathRig({
			answer: (raw) => (++sent === 2 ? unpaid : { result: keccak256(raw) }),
			mines: (_, nth) => nth >= 1,
			journal: (e) => {
				if (!refused && line.test(e.event)) {
					refused = true
					throw new Error("ENOSPC: no space left on device")
				}
			},
		})
		try {
			expect(await rig.approver.tick().catch((e: Error) => e.name)).toBe("WaitForTransactionReceiptTimeoutError")
			rig.node.base = 419_500_000n
			expect(await rig.approver.tick().catch((e: Error) => (e as SendPathError).kind)).toBe("journal")
			// Topped up, and the base fee back at 50 Mwei: the next repricing outbids only the first post.
			rig.node.base = 50_000_000n
			await rig.approver.tick()
			expect([rig.fees(), rig.approver.root()]).toEqual([[1_176_000n, 840_000_000n, 101_000_000n], 1n])
		} finally {
			rig.stop()
		}
	},
)

test.each([
	["final", 98],
	["journal", 98],
	["final", 100],
	["journal", 100],
] as const)("names once a repricing ended %s, which may be out, among a post's hashes, whichever lands (hash %d)", async (kind, lands) => {
	// The first post is admitted and never mined; its repricing `hash(98)` ends `kind` twice, the same bytes each
	// time, though it may be out; the next, `hash(100)`, is admitted, and its receipt wait finds `hash(lands)` mined.
	const writes: Write[] = []
	const ended = { hash: hash(98), nonce: 12, sender: POSTMAN }
	const postman = {
		account: { address: POSTMAN },
		writeContract: async (w: Write) => {
			writes.push(w)
			if (writes.length === 2 || writes.length === 3) throw new SendPathError(kind, "not admitted", ended, undefined, undefined, true)
			return writes.length === 1 ? hash(99) : hash(100)
		},
	}
	const mined = { transactionHash: hash(lands), status: "0x1", blockNumber: "0x1", logs: [] }
	const receipt = (h: Hex) => (h === hash(99) ? null : h === hash(100) ? mined : undefined)
	const lines: string[] = []
	const approver = createApprover({
		client: fakeClient([deposit(1, OWNER)], { mined: () => 12, receipt }),
		wallet: postman as never,
		path,
		labels,
		owners: [OWNER],
		deployment,
		log: (l) => lines.push(l),
		receiptTimeoutMs: 50,
	})
	for (let i = 0; i < 4; i++) await approver.tick().catch(() => {})
	const others = [hash(99), hash(98), hash(100)].filter((h) => h !== hash(lands)).join(", ")
	expect([writes.length, approver.root(), lines]).toEqual([
		4,
		1n,
		[`root 1 posted in ${hash(lands)} over 1 labels, in place of ${others} at nonce 12`],
	])
})

test("outbids sends that may be out at their nonce, and past the fee cap sends the one holding it again, naming them", async () => {
	// At a 350,000,000-wei base fee a post is priced 701,000,000 wei; one 1.25-fold bump fits under 1 gwei, two do not.
	const outs = [
		{ hash: hash(97), mayBeOut: true },
		{ hash: hash(98), mayBeOut: true },
	]
	const { writes, fees, postman } = budgetPostman(outs)
	const { released, resent, path } = sendPath()
	const lines: string[] = []
	// No post's receipt is found until the one holding the nonce goes out again.
	const receipt = (h: Hex) => (BigInt(h) >= 97n && !resent.includes(h) ? null : undefined)
	const client = fakeClient([deposit(1, OWNER)], { mined: () => 12, base: 350_000_000n, receipt })
	const o: ApproverOptions = {
		client,
		wallet: postman,
		path,
		labels,
		owners: [OWNER],
		deployment,
		log: (l) => lines.push(l),
		receiptTimeoutMs: 50,
	}
	const approver = createApprover(o)
	const ends: string[] = []
	for (let i = 0; i < 5; i++)
		ends.push(
			await approver.tick().then(
				() => "posted",
				(e: Error) => (e.name === "WaitForTransactionReceiptTimeoutError" ? "waited" : e.message),
			),
		)
	// Each send that may be out gets its receipt wait before the next outbids it.
	expect(ends).toEqual(["the send failed", "waited", "the send failed", "waited", "posted"])
	expect(writes.map(fees)).toEqual([
		[undefined, 701_000_000n, 1_000_000n],
		[12, 876_250_001n, 1_250_001n],
	])
	expect([released, resent, approver.approved(), approver.root()]).toEqual([[hash(97)], [hash(97)], [1n], 1n])
	expect(lines.filter((l) => l.startsWith("root "))).toEqual([
		`root 1 at nonce 12: outbidding ${hash(97)}, ${hash(98)} passes the fee cap, so ${hash(97)} goes out again`,
		`root 1 posted in ${hash(97)} over 1 labels, in place of ${hash(98)} at nonce 12`,
	])
})

test("logs a stranded post dropped when its nonce was mined but the registry holds another root", async () => {
	let mined = 12
	const { approver, writes, lines } = strandedRig({ mined: () => mined, latestRoot: () => (mined === 12 ? 0n : 7n) })
	await approver.tick().catch(() => {})
	mined = 13
	await approver.tick().catch(() => {})
	expect(lines.filter((l) => l.startsWith("root ")).slice(0, 1)).toEqual([
		`root 1 dropped: nonce 12 (${hash(99)}) was mined, but the registry's latest root is 7`,
	])
	expect([writes.length > 0, approver.approved()]).toEqual([true, []])
})

test("reads a transaction with two deposits once, and approves none of them", async () => {
	const calls: Call[] = []
	const client = fakeClient([deposit(1, OWNER, { twice: true }), deposit(2, OWNER)], { calls })
	const approver = createApprover({ client, wallet, path, labels, owners: [OWNER], deployment, log: () => {} })
	await approver.tick()
	expect([receiptsOf(calls).filter((n) => n < 99), approver.approved()]).toEqual([[1, 2], [2n]])
})

// ─── The dry run ───

const KEY = `0x${"ab".repeat(32)}` as Hex
/** Order-sensitive, so leaves that are not the posted set, in its order, rebuild another root. */
const planLabels: Labels = {
	publicKey: KEY,
	labelOf: (_c, commitment) => commitment,
	leafOf: (l) => l + 1000n,
	rootOf: async (leaves) => leaves.reduce((r, l) => r * 31n + l, 7n),
}
const previous: { publicKey: unknown; leaves: unknown } = { publicKey: KEY, leaves: [] }
const server = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	fetch(req) {
		const { pathname } = new URL(req.url)
		if (pathname === "/public-key") return Response.json({ publicKey: previous.publicKey })
		if (pathname === "/association-set/leaves") return Response.json({ leaves: previous.leaves })
		return new Response(null, { status: 404 })
	},
})
afterAll(() => server.stop(true))

test("plans the set against the running ASP, posting nothing, and refuses a dropped leaf, foreign leaves and another key", async () => {
	const calls: Call[] = []
	let latest = 0n
	// Deposit 2 is past maxValue: an ASP that served it would lose it on restart.
	const deposits = [deposit(1, OWNER), deposit(2, stranger(2), { value: 500n }), deposit(3, stranger(3), { value: 5n })]
	const client = fakeClient(deposits, { latestRoot: () => latest, calls })
	const plan = () =>
		planAssociationSet({
			client,
			labels: planLabels,
			owners: [OWNER],
			anyDepositor: policy(),
			deployment,
			previous: `http://127.0.0.1:${server.port}`,
			log: () => {},
		}).then(
			(p) => p,
			(e: Error) => e.message,
		)
	const serve = async (leaves: unknown[], root?: bigint) => {
		previous.leaves = leaves.map(String)
		latest = root ?? (await planLabels.rootOf(leaves as bigint[]))
	}

	await serve([1001n])
	expect(await plan()).toEqual({
		previousLeaves: 1,
		candidateLeaves: 2,
		ownerLabels: 1,
		nonOwnerLabels: 1,
		skipped: 1,
		root: await planLabels.rootOf([1001n, 1003n]),
		previousRoot: await planLabels.rootOf([1001n]),
	})
	await serve([1001n, 1002n])
	expect(await plan()).toMatch(/^1 of the previous ASP's 2 leaves would drop out, the first 1002: .* the chain no longer yields them/)
	await serve([1001n], 5n)
	expect(await plan()).toMatch(/^the previous ASP's 1 leaves rebuild root \d+, not the registry's latest 5$/)
	await serve(["0x01"], 0n)
	expect(await plan()).toBe("the previous ASP's leaf 0 is not a field element in decimal")
	previous.publicKey = `0x${"cd".repeat(32)}`
	const before = calls.length
	expect(await plan()).toBe(`the previous ASP serves public key ${previous.publicKey}, not this postman key's ${KEY}`)
	expect(calls.slice(before)).toEqual([])
	expect(calls.map((c) => c.method).filter((m) => m.startsWith("eth_send"))).toEqual([])
	previous.publicKey = KEY
	expect(
		await planAssociationSet({
			client,
			labels: planLabels,
			owners: [OWNER],
			deployment,
			previous: "http://10.0.0.1:1",
			log: () => {},
		}).catch((e: Error) => e.message),
	).toBe("the previous ASP must be an http(s) URL on loopback, not http://10.0.0.1:1")
})
