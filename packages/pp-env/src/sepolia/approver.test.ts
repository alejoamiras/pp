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
	padHex,
	type PublicClient,
	parseAbiItem,
	toHex,
	type WalletClient,
} from "viem"
import { SendPathError } from "../send-path.ts"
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
const FEE_HISTORY = {
	oldestBlock: "0x1",
	baseFeePerGas: Array(21).fill(toHex(88_000)),
	gasUsedRatio: Array(20).fill(1),
	reward: Array(20).fill([toHex(10_000)]),
}

/**
 * A node that filters `eth_getLogs` by block range and by topic as a real one does: null or an empty
 * list matches anything, a list any member. `eth_call` answers `latestRoot`, default 0; a receipt is
 * `o.receipt`'s answer when it gives one (null: not found), a pending transaction `o.pending`'s, the
 * postman's mined count `o.mined`'s; every request is pushed to `o.calls`.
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
		eth_feeHistory: () => FEE_HISTORY,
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
/** A send path as the approver sees it: post `hash(99 + n)` admitted at nonce `12 + n`, each release logged. */
const sendPath = () => {
	const released: Hex[] = []
	return { released, path: { nonceOf: (h: Hex) => Number(BigInt(h)) - 87, reprice: (h: Hex) => void released.push(h) } }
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
	// Block 6000 is past the first 5,000-block chunk, so the cap reached in that chunk switches the filter.
	const deposits = [deposit(1, stranger(1)), deposit(2, OWNER, { block: 6000 }), deposit(3, stranger(3), { block: 6000 })]
	const client = fakeClient(deposits, { head: () => 6000, calls })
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

test("settles a post whose send may be out as one whose wait ran out, outbidding each repricing that may be out too", async () => {
	const writes: Write[] = []
	// The first post and the first repricing run out of send budget unanswered: either may be out at nonce 12.
	const outs = [hash(97), hash(98)]
	const postman = {
		account: { address: POSTMAN },
		writeContract: async (w: Write) => {
			writes.push(w)
			const out = outs.shift()
			if (!out) return hash(99)
			const cause = new SendPathError("budget", `${out} was not admitted`, { hash: out, nonce: 12, sender: POSTMAN })
			throw new Error("the send failed", { cause })
		},
	}
	const { released, path } = sendPath()
	const client = fakeClient([deposit(1, OWNER)], {
		mined: () => 12,
		receipt: (h) => (h === hash(97) || h === hash(98) ? null : undefined),
	})
	const o: ApproverOptions = {
		client,
		wallet: postman as never,
		path,
		labels,
		owners: [OWNER],
		deployment,
		log: () => {},
		receiptTimeoutMs: 50,
	}
	const approver = createApprover(o)
	expect(await approver.tick().catch((e: Error) => e.message)).toBe("the send failed")
	expect(await approver.tick().catch((e: Error) => e.message)).toBe("the send failed")
	await approver.tick()
	// Never a fresh nonce: each send at 12 beats the last one that may be out, and the first post keeps the release.
	expect(writes.map((w) => [w.nonce, w.maxFeePerGas, w.maxPriorityFeePerGas])).toEqual([
		[undefined, 1_176_000n, 1_000_000n],
		[12, 1_470_001n, 1_250_001n],
		[12, 1_837_502n, 1_562_502n],
	])
	expect([released, approver.approved(), approver.root()]).toEqual([[hash(97), hash(97)], [1n], 1n])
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
