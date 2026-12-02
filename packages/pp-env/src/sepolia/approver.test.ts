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
import { createApprover, planAssociationSet } from "./approver.ts"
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

/**
 * A node that filters `eth_getLogs` by block range and by topic as a real one does: null or an empty
 * list matches anything, a list any member. `eth_call` answers `latestRoot`, default 0; every request
 * is pushed to `o.calls`.
 */
function fakeClient(
	deposits: ReturnType<typeof deposit>[],
	o: { head?: () => number; latestRoot?: () => bigint; calls?: Call[] } = {},
): PublicClient {
	const matches = (want: Hex | Hex[] | null | undefined, got: Hex | null | undefined) =>
		want == null ||
		(Array.isArray(want)
			? want.length === 0 || want.some((w) => w.toLowerCase() === got?.toLowerCase())
			: want.toLowerCase() === got?.toLowerCase())
	const request = async ({ method, params }: Call) => {
		o.calls?.push({ method, params })
		if (method === "eth_chainId") return "0xaa36a7"
		if (method === "eth_blockNumber") return toHex(o.head?.() ?? 1)
		if (method === "eth_getLogs") {
			const q = params?.[0] as { topics?: (Hex | Hex[] | null)[]; fromBlock: Hex; toBlock: Hex }
			const inRange = (b: Hex) => BigInt(b) >= BigInt(q.fromBlock) && BigInt(b) <= BigInt(q.toBlock)
			return deposits
				.flatMap((d) => d.entries)
				.filter((l) => inRange(l.blockNumber) && (q.topics ?? []).every((t, i) => matches(t, l.topics[i])))
		}
		if (method === "eth_getTransactionReceipt") {
			const d = deposits.find((x) => x.tx === (params?.[0] as Hex))
			return { transactionHash: params?.[0], status: "0x1", blockNumber: "0x1", logs: d?.logs ?? [] }
		}
		if (method === "eth_call") return uints(o.latestRoot?.() ?? 0n)
		throw new Error(`unserved: ${method}`)
	}
	return createPublicClient({ transport: custom({ request }), pollingInterval: 10, cacheTime: 0 }) as PublicClient
}

const labels: Labels = { publicKey: "0x", labelOf: (_c, commitment) => commitment, leafOf: (l) => l, rootOf: async (l) => BigInt(l.length) }
const wallet = { writeContract: async () => hash(99) } as unknown as WalletClient as never
const deployment = { aspRegistry: REGISTRY, pool: POOL, entrypoint: ENTRYPOINT, deployBlock: 1n }

test("approves the deposits of every listed owner and no other depositor's, and refuses an empty list", async () => {
	const [a, b, stranger] = [addr(10), addr(11), addr(12)]
	const client = fakeClient([deposit(1, a), deposit(2, stranger), deposit(3, b)])
	const approver = createApprover({ client, wallet, labels, owners: [a, b], deployment, log: () => {} })
	await approver.tick()
	expect(approver.approved()).toEqual([1n, 3n])
	expect(() => createApprover({ client, wallet, labels, owners: [] as never, deployment, log: () => {} })).toThrow("at least one owner")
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
	const approver = createApprover({ client, wallet, labels, owners: [OWNER], anyDepositor, deployment, log: (l) => lines.push(l) })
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
	const o = { client, wallet: failing as never, labels, owners: [], anyDepositor, deployment, log: (l: string) => lines.push(l) }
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
	const o = { client, wallet: postman as never, labels, owners: [OWNER], anyDepositor, deployment, log: (l: string) => lines.push(l) }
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
	const o = { client, wallet: postman as never, labels: slow, owners: [], anyDepositor, deployment, log: () => {} }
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

test("reads a transaction with two deposits once, and approves none of them", async () => {
	const calls: Call[] = []
	const client = fakeClient([deposit(1, OWNER, { twice: true }), deposit(2, OWNER)], { calls })
	const approver = createApprover({ client, wallet, labels, owners: [OWNER], deployment, log: () => {} })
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
