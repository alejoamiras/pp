// The birth half of a tick (scan, sort, birth root, and for a post the snapshot body, which rebuilds both
// trees) against a fake source whose node calls each sleep `--rtt` ms, as many as the live adapter makes.
// Run: bun run bench:tick [--growth=1600,6400] [--steady=242144] [--ticks=10] [--rtt=135] [--memory=65536]
// A zero size skips that part. Prints one JSON line per measurement and exits 1 when a steady tick misses
// its bound (a changing tick 120 s, a heartbeat post 300 s) or the changing ticks drift.
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { aspLeaf, buildLeanImt } from "@pp/bridge-spec"
import {
	birthId,
	birthLabel,
	requestKeyHash,
	requestLabel,
	siloedBirthNullifier,
	siloedRequestCompletion,
	siloedRequestNullifier,
	siloedRequestValidity,
} from "@pp/bridge-spec/birth"
import type { Receipt, RequestPaid } from "../src/births/check"
import { BirthReader } from "../src/births/reader"
import type { BirthPin, BirthSource, FoundBirth, FoundRequest } from "../src/births/source"
import { referenceLeaves } from "../src/births/test-utils/reference"
import { SnapshotBook } from "../src/server"

const token = AztecAddress.fromBigIntUnsafe(0x7001n)
const owner = AztecAddress.fromBigIntUnsafe(0x1f2e3d4c5b6a79881726354453627180a9b8c7d6e5f40312233445566778899an)
const intake = AztecAddress.fromBigIntUnsafe(0x0b1a2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8fn)
const payer = AztecAddress.fromBigIntUnsafe(0x2f3e4d5c6b7a8998a7b6c5d4e3f201122334455667788990aabbccddeeff0011n)
const KEY_HASH = requestKeyHash({ key: 0x6e70n })
/** Shields per transaction, as a batching wallet sends them. */
const BATCH = 21
/** The network's most: one checkpoint of 72 transactions between two ticks. */
const ARRIVALS = { shieldTxs: 24, requests: 24 }

const arg = (name: string, fallback: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback
const sizes = (s: string) => s.split(",").filter(Boolean).map(Number)
const rtt = Number(arg("rtt", "135"))
const sleep = (ms: number) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve())
const hashOf = (n: number) => `0x${n.toString(16).padStart(64, "0")}`
const json = (o: Record<string, unknown>) => console.log(JSON.stringify(o, (_, v) => (typeof v === "bigint" ? v.toString() : v)))

/** A chain of blocks holding births and requests of one token, growing one block per tick. */
class World {
	births: FoundBirth[] = []
	requests: FoundRequest[] = []
	payments: RequestPaid[] = []
	receipts = new Map<string, Receipt>()
	height = 0
	private n = 0

	receipt(block: number, nullifiers: bigint[], extra: Partial<Receipt> = {}): Receipt {
		return {
			success: true,
			consistent: true,
			block,
			blockHash: hashOf(block),
			nullifiers,
			paid: [],
			debits: [],
			anchored: "ok",
			...extra,
		}
	}

	/** One new block with `shieldTxs` batched shield transactions and `requests` paid requests. */
	async mine(shieldTxs: number, requests: number): Promise<void> {
		const block = ++this.height
		const at = { block, hash: hashOf(block) }
		const jobs: Promise<void>[] = []
		for (let t = 0; t < shieldTxs; t++) jobs.push(this.shieldTx(block, at))
		for (let r = 0; r < requests; r++) jobs.push(this.request(block, at))
		await Promise.all(jobs)
	}

	private async shieldTx(block: number, at: { block: number; hash: string }): Promise<void> {
		const txHash = hashOf(0x5000_0000 + ++this.n)
		const r = this.receipt(block, [])
		for (let i = 0; i < BATCH; i++) {
			const birthSecret = BigInt(++this.n) << 8n
			const label = birthLabel({ token, owner, amount: 1n, birthSecret })
			this.births.push({ event: { label, secret: birthSecret, owner, amount: 1n }, txHash, at })
			r.debits.push({ birthId: birthId({ label, birthSecret }), owner, amount: 1n })
			r.nullifiers.push(await siloedBirthNullifier({ token, owner, birthSecret }))
		}
		this.receipts.set(txHash, r)
	}

	private async request(block: number, at: { block: number; hash: string }): Promise<void> {
		const i = ++this.n
		const [secret, commitment] = [BigInt(i) << 9n, BigInt(i) << 10n]
		const [opening, payment] = [hashOf(0x6000_0000 + i), hashOf(0x7000_0000 + i)]
		this.requests.push({
			event: { label: requestLabel({ token, birthSecret: secret }), secret, keyHash: KEY_HASH, commitment },
			txHash: opening,
			at,
		})
		const opened = await Promise.all([
			siloedRequestNullifier({ token, birthSecret: secret }),
			siloedRequestValidity({ token, commitment, keyHash: KEY_HASH, intake }),
		])
		this.receipts.set(opening, this.receipt(block, opened))
		const paid = [{ commitment, payer, amount: 1n }]
		this.receipts.set(payment, this.receipt(block, [await siloedRequestCompletion({ token, commitment })], { paid }))
		this.payments.push({ commitment, payer, amount: 1n, txHash: payment, block })
	}

	get pin(): BirthPin {
		return { number: this.height, hash: hashOf(this.height) }
	}
}

/** Node calls cost `ms` each, as many as the live adapter makes; the PXE's reads are local and free here. */
function source(w: World, ms: () => number) {
	const calls = { node: 0, receipts: 0 }
	const trip = async (n = 1) => {
		calls.node += n
		for (let i = 0; i < n; i++) await sleep(ms())
	}
	const src: BirthSource = {
		syncedBlock: async () => w.height,
		blockHash: async (n) => {
			await trip()
			return hashOf(n)
		},
		announcements: async (_, to) => w.births.filter((b) => b.at.block <= to),
		requests: async (_, to) => w.requests.filter((r) => r.at.block <= to),
		// A page holds 20 events, each page anchored at the pin.
		payments: async (_, from, pin) => {
			const found = w.payments.filter((p) => p.block >= from && p.block <= pin.number)
			await trip(Math.max(1, Math.ceil(found.length / 20)))
			return found
		},
		// getTxReceipt, the archive witness, the block's header, the effect's witness.
		receipt: async (_, txHash) => {
			calls.receipts++
			await trip(4)
			return w.receipts.get(txHash) as Receipt
		},
		// The pin's header, read once per pin, then the archive witness and the block's header.
		isAncestor: async () => {
			await trip(2)
			return true
		},
	}
	return { src, calls }
}

const ascending = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0)
const POOL = Array.from({ length: 1_000 }, (_, i) => aspLeaf(BigInt(i + 1)))
const POOL_ROOT = buildLeanImt(POOL).root

/** One tick's birth half, timed by part: the scan, the birth root (rebuilt only when the leaves change), the body. */
async function tick(reader: BirthReader, w: World, memo: { leaves: bigint[]; root: bigint } | null, post: boolean) {
	const t0 = performance.now()
	const scan = await reader.leaves(w.pin)
	const t1 = performance.now()
	const leaves = [...(scan.leaves ?? [])].sort(ascending)
	const same = memo && memo.leaves.length === leaves.length && memo.leaves.every((l, i) => l === leaves[i])
	const root = same ? memo.root : buildLeanImt(leaves).root
	const t2 = performance.now()
	if (post) new SnapshotBook().prepare({ sequence: 1n, poolRoot: POOL_ROOT, birthRoot: root, poolLeaves: POOL, birthLeaves: leaves }, 0n)
	const t3 = performance.now()
	const ms = (a: number, b: number) => Math.round(b - a)
	return { scan, memo: { leaves, root }, scanMs: ms(t0, t1), rootMs: ms(t1, t2), bodyMs: ms(t2, t3), totalMs: ms(t0, t3) }
}

/** A world of about `items` items, 80 % shields batched 21 a transaction and 20 % paid requests, in 100 blocks. */
async function worldOf(items: number): Promise<World> {
	const w = new World()
	const requests = Math.round(items * 0.2)
	const shieldTxs = Math.round((items - requests) / BATCH)
	for (let b = 0; b < 100; b++) await w.mine(Math.round(shieldTxs / 100), Math.round(requests / 100))
	return w
}

/** The full scan of every tick before this change against the new reader's tick, by calls and projected time. */
async function growth(items: number): Promise<void> {
	const w = await worldOf(items)
	const old = source(w, () => 0)
	const c0 = performance.now()
	await referenceLeaves(
		{ ...old.src, payments: (t, to) => old.src.payments(t, 1, { number: to, hash: hashOf(to) }) },
		[token],
		intake,
		w.pin,
	)
	const oldCpu = performance.now() - c0
	// Every read of the old scan waits for the one before it.
	const oldSec = (oldCpu + old.calls.node * rtt) / 1000
	let delay = 0
	const now = source(w, () => delay)
	const reader = new BirthReader(now.src, [token], intake, () => {})
	await reader.leaves(w.pin)
	await w.mine(0, 0)
	delay = rtt
	const before = now.calls.node
	const t = await tick(reader, w, null, false)
	json({
		part: "growth",
		items,
		oldCalls: old.calls.node,
		oldSec: +oldSec.toFixed(1),
		newCalls: now.calls.node - before,
		newScanMs: t.scanMs,
	})
}

type Row = { kind: "unchanged" | "heartbeat" | "changing"; totalMs: number; reads: string }

/** Ticks on a kept history: each mines one block, empty or holding the network's most, and some post. */
async function steady(items: number, ticks: number): Promise<Row[]> {
	const w = await worldOf(items)
	let delay = 0
	const { src, calls } = source(w, () => delay)
	const reader = new BirthReader(src, [token], intake, () => {})
	const first = await tick(reader, w, null, true)
	json({
		part: "restart",
		items: first.scan.counts.births + first.scan.counts.requests,
		cpuScanMs: first.scanMs,
		rootMs: first.rootMs,
		bodyMs: first.bodyMs,
	})
	delay = rtt
	let memo = first.memo
	const rows: Row[] = []
	const plan: Row["kind"][] = ["unchanged", "heartbeat", ...Array<Row["kind"]>(ticks).fill("changing")]
	for (const kind of plan) {
		await (kind === "changing" ? w.mine(ARRIVALS.shieldTxs, ARRIVALS.requests) : w.mine(0, 0))
		const [node, receipts] = [calls.node, calls.receipts]
		const t = await tick(reader, w, memo, kind !== "unchanged")
		memo = t.memo
		const [nodeCalls, receiptReads] = [calls.node - node, calls.receipts - receipts]
		rows.push({ kind, totalMs: t.totalMs, reads: `${nodeCalls}:${receiptReads}` })
		const { totalMs, scanMs, rootMs, bodyMs } = t
		json({
			part: "steady",
			kind,
			totalMs,
			scanMs,
			rootMs,
			bodyMs,
			nodeCalls,
			receipts: receiptReads,
			leaves: memo.leaves.length,
			counts: t.scan.counts,
		})
	}
	return rows
}

function median(xs: number[]): number {
	const s = [...xs].sort((a, b) => a - b)
	return s.length % 2 ? (s[(s.length - 1) / 2] ?? 0) : ((s[s.length / 2 - 1] ?? 0) + (s[s.length / 2] ?? 0)) / 2
}

async function memory(items: number): Promise<void> {
	const gc = (globalThis as { Bun?: { gc(full: boolean): void } }).Bun?.gc
	const heap = () => {
		gc?.(true)
		return process.memoryUsage().heapUsed
	}
	const w = await worldOf(items)
	const before = heap()
	const reader = new BirthReader(source(w, () => 0).src, [token], intake, () => {})
	await reader.leaves(w.pin)
	const kept = heap() - before
	const mb = (b: number) => Math.round(b / 2 ** 20)
	json({ part: "memory", items, keptMb: mb(kept), rssMb: mb(process.memoryUsage().rss), keptMbAt2e18: mb((kept * 2 ** 18) / items) })
}

for (const n of sizes(arg("growth", "1600,6400"))) await growth(n)
let failed = false
const items = Number(arg("steady", String(2 ** 18 - 20_000)))
if (items > 0) {
	const rows = await steady(items, Number(arg("ticks", "10")))
	const changingRows = rows.filter((r) => r.kind === "changing")
	const changing = changingRows.map((r) => r.totalMs)
	const heartbeat = rows.filter((r) => r.kind === "heartbeat").map((r) => r.totalMs)
	// Flat: every changing tick reads the same, and the later half is not slower than the earlier one beyond
	// the noise of a shared host, where the root and the snapshot body alone swing by half from tick to tick.
	const half = Math.floor(changing.length / 2)
	const flat =
		new Set(changingRows.map((r) => r.reads)).size === 1 &&
		median(changing.slice(half)) <= 1.25 * median(changing.slice(0, half)) + 1_000
	failed = Math.max(...changing) > 120_000 || Math.max(...heartbeat) > 300_000 || !flat
	json({ part: "verdict", changingMaxMs: Math.max(...changing), heartbeatMaxMs: Math.max(...heartbeat), flat, pass: !failed })
}
const kept = Number(arg("memory", String(2 ** 16)))
if (kept > 0) await memory(kept)
process.exit(failed ? 1 : 0)
