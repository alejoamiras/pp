import { aspLeaf, buildLeanImt, combineRoots } from "@pp/bridge-spec"
import { RECORD_LAYOUT, type RootRecord, serializeAspSnapshot } from "@pp/label-paths"
import { afterEach, describe, expect, test, vi } from "vitest"
import { served, TIP, TRUST } from "../../test-utils/asp-record"
import { virtualTimer } from "../../test-utils/timer"
import type { AllowListCode } from "../errors"
import type { RecordCheck } from "../ports"
import { type JobWorker, stackAllowList } from "./allow-list"
import { snapshotJobs } from "./snapshot-jobs"
import type { JobRequest } from "./snapshot-protocol"
import { handled } from "../../test-utils/handled"
import { POLL_MS } from "../timer"
import { checkedSend } from "./token-sends"

/** Every record check run on this thread, the in-process workers' included. */
const recordChecks = vi.hoisted(() => ({ runs: 0 }))
vi.mock("./record-check", async (load) => {
	const real = await load<typeof import("./record-check")>()
	return {
		checkRecord: (c: RecordCheck) => {
			recordChecks.runs++
			return real.checkRecord(c)
		},
	}
})

const NODE = "http://127.0.0.1:8080"
const BOT = "http://127.0.0.1:9090"
const REGISTRY = `0x${"0a".repeat(32)}` as const
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`

const poolLeaves = [11n, 22n].map(aspLeaf)
const poolRoot = buildLeanImt(poolLeaves).root
const recordOf = (sequence: bigint, rootTime = 1_000n): RootRecord => ({
	sequence,
	root: combineRoots(poolRoot, 0n),
	priorRoot: 0n,
	poolRoot,
	birthRoot: 0n,
	l1Block: 3n,
	rootTime,
	poolSize: 2n,
	birthSize: 0n,
})
const body = (sequence: bigint, declared = poolRoot) =>
	JSON.stringify({
		...JSON.parse(serializeAspSnapshot({ sequence, poolRoot, birthRoot: 0n, poolLeaves, birthLeaves: [] })),
		poolRoot: String(declared),
	})

/** A request held until its signal aborts, as a real one ends then. */
const heldUntilAbort = (signal?: AbortSignal | null) =>
	new Promise<Response>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)))

/**
 * A node that answers `latest` with `tip`, block data by hash or height, storage by hash, and a bot that serves
 * `snapshots`; every request is logged.
 */
function chain(now: () => number = () => 0) {
	const blocks = new Map<string, { number?: number; timestamp: number; record: RootRecord }>()
	const snapshots = new Map<bigint, string>()
	const s = {
		tip: "",
		blocks,
		snapshots,
		holdBot: false,
		holdNode: false,
		rpc: [] as { method: string; params: unknown[] }[],
		/** Each node request's signal, in order. */
		signals: [] as (AbortSignal | null | undefined)[],
		bot: [] as string[],
		/** When each bot request came, on `now`. */
		botAt: [] as number[],
		/** Runs once, right after a block-data answer: a new block can land between the two reads. */
		afterBlockData: null as (() => void) | null,
		/** Runs once, right after a bot answer: a post can land between a download and the read after it. */
		afterBot: null as (() => void) | null,
	}
	const field = (v: bigint) => `0x${v.toString(16)}`
	const fetchFn = (async (url: string, init?: RequestInit) => {
		if (url.startsWith(BOT)) {
			s.bot.push(url.slice(BOT.length))
			s.botAt.push(now())
			if (s.holdBot) return new Promise<Response>(() => {})
			const text = snapshots.get(BigInt(url.split("/").at(-1) as string))
			const next = s.afterBot
			s.afterBot = null
			next?.()
			return text === undefined ? new Response(null, { status: 404 }) : new Response(text)
		}
		const { method, params } = JSON.parse(init?.body as string) as { method: string; params: unknown[] }
		s.rpc.push({ method, params })
		s.signals.push(init?.signal)
		if (s.holdNode) return heldUntilAbort(init?.signal)
		const at = (p: unknown) =>
			p === "latest"
				? s.tip
				: typeof p === "number"
					? ([...blocks].find(([, b]) => b.number === p)?.[0] ?? "")
					: (p as { hash: string }).hash
		if (method === "node_getBlockData") {
			const h = at(params[0])
			const b = blocks.get(h)
			const answer = Response.json({
				result: b ? { blockHash: h, header: { globalVariables: { blockNumber: b.number, timestamp: b.timestamp } } } : null,
			})
			const next = s.afterBlockData
			s.afterBlockData = null
			next?.()
			return answer
		}
		const r = blocks.get(at(params[0]))?.record as RootRecord
		const read = RECORD_LAYOUT.find((e) => e.slot === BigInt(params[2] as string))
		return Response.json({ result: field(r[read?.field as keyof RootRecord]) })
	}) as typeof fetch
	const post = (n: number, timestamp: number, record: RootRecord) => {
		blocks.set(hash(n), { number: n, timestamp, record })
		s.tip = hash(n)
	}
	return { s, fetchFn, post }
}

/**
 * In-process workers over the real job code; `hold` keeps each check, the record's too, unanswered until a `release`,
 * and `holdLoads` each load until a `releaseLoads`.
 */
function workers(o: { hold?: boolean; holdLoads?: boolean } = {}) {
	const made: { requests: JobRequest[]; terminated: boolean; crash(): void; release(): void; releaseLoads(): void }[] = []
	const factory = (): JobWorker => {
		let crash = () => {}
		let reply: Parameters<JobWorker["onReply"]>[0] = () => {}
		const jobs = snapshotJobs((r) => reply(r))
		let released = 0
		const release = () => {
			const checks = log.requests.filter((req) => req.kind !== "load")
			for (const req of checks.slice(released)) jobs.handle(req)
			released = checks.length
		}
		const releaseLoads = () => {
			for (const req of log.requests.filter((q) => q.kind === "load")) jobs.handle(req)
		}
		const log = { requests: [] as JobRequest[], terminated: false, crash: () => crash(), release, releaseLoads }
		made.push(log)
		return {
			post(req) {
				log.requests.push(req)
				const held = req.kind === "load" ? o.holdLoads : o.hold
				if (!held) queueMicrotask(() => jobs.handle(req))
			},
			onReply(f) {
				reply = f
			},
			onError(f) {
				crash = f
			},
			terminate() {
				log.terminated = true
			},
		}
	}
	return { made, factory, loads: () => made.flatMap((w) => w.requests).filter((r) => r.kind === "load").length }
}

function rig(o: { hold?: boolean; holdLoads?: boolean } = {}) {
	const timer = virtualTimer()
	const c = chain(timer.now)
	const w = workers(o)
	vi.stubGlobal("fetch", c.fetchFn)
	const port = stackAllowList({ nodeUrl: NODE, registry: REGISTRY, botUrl: BOT, timer, worker: w.factory, fetch: c.fetchFn })
	return { ...c, w, timer, port }
}

type Rig = ReturnType<typeof rig>

afterEach(() => void vi.unstubAllGlobals())

const flush = () => new Promise((r) => setTimeout(r, 0))

/** One background load, and how it ended: the failure it met, or `null`. */
async function loadEnd(r: Rig): Promise<AllowListCode | null> {
	const { loads } = await r.port.loaded()
	await r.port.load()
	return r.port.nextLoad(loads)
}

describe("the stack's allow list", () => {
	test("reads the record and its time at one block hash, and a load fetches the snapshot of the record it reads", async () => {
		const r = rig()
		r.post(40, 1_500, recordOf(7n))
		r.s.snapshots.set(8n, body(8n))
		// Block 41 lands between the time read and the record read: only a read pinned to 40 still sees 7.
		r.s.afterBlockData = () => r.post(41, 1_600, recordOf(8n))
		const view = await r.port.current()
		expect(view).toEqual({ record: recordOf(7n), nowSec: 1_500n })
		const storage = r.s.rpc.filter((q) => q.method === "node_getPublicStorageAt")
		expect(storage).toHaveLength(9)
		for (const q of storage) expect(q.params[0]).toEqual({ number: 40, hash: hash(40) })
		expect(await r.port.load()).toBe(true)
		expect(r.s.bot).toEqual(["/v1/snapshots/8"])
		await expect(r.port.loaded()).resolves.toEqual({ view: { record: recordOf(8n), nowSec: 1_600n }, loads: 1 })
		await expect(r.port.check(view, 11n)).resolves.toMatchObject({ state: "ACTIVE" })
		expect(r.s.bot).toHaveLength(1)
		// A check reads no time: no record ages out.
		const check = r.w.made[0]?.requests.find((q) => q.kind === "check")
		expect(Object.keys(check ?? {}).sort()).toEqual(["key", "kind", "label", "record"])
	})

	test("a check asks the list server for nothing: lists no load has loaded yet read as loading", async () => {
		const r = rig()
		r.post(40, 1_100, recordOf(7n))
		r.s.snapshots.set(7n, body(7n))
		const view = await r.port.current()
		await expect(r.port.check(view, 11n)).rejects.toMatchObject({ code: "LIST_LOADING" })
		await expect(r.port.loaded()).resolves.toMatchObject({ view: null })
		expect([r.s.bot, r.w.made]).toEqual([[], []])
	})

	test("a load asked for while one runs is that one, and a wait for the next load ends with it, at once if it has", async () => {
		const r = rig({ holdLoads: true })
		r.post(40, 1_100, recordOf(7n))
		r.s.snapshots.set(7n, body(7n))
		const stop = new AbortController()
		const [waited, stopped] = [r.port.nextLoad(0), handled(r.port.nextLoad(0, stop.signal))]
		const [first, second] = [r.port.load(), r.port.load()]
		expect(second).toBe(first)
		await vi.waitFor(() => expect(r.w.loads()).toBe(1))
		await expect(r.port.loaded()).resolves.toEqual({ view: null, loads: 0 })
		stop.abort()
		await expect(stopped).rejects.toMatchObject({ code: "LIST_CANCELLED" })
		r.w.made[0]?.releaseLoads()
		await expect(first).resolves.toBe(true)
		await expect(waited).resolves.toBeNull()
		// A wait from what was read before that load ended does not miss it.
		await expect(r.port.nextLoad(0)).resolves.toBeNull()
		expect([r.s.bot, r.w.loads()]).toEqual([["/v1/snapshots/7"], 1])
		await expect(r.port.nextLoad(1, AbortSignal.abort())).rejects.toMatchObject({ code: "LIST_CANCELLED" })
	})

	test("the lists loaded answer for a later record while their root is its prior, and only its own lists refuse a label", async () => {
		const r = rig()
		r.post(40, 1_100, recordOf(7n))
		r.s.snapshots.set(7n, body(7n))
		await r.port.load()
		const grownLeaves = [11n, 22n, 33n].map(aspLeaf)
		const grownRoot = buildLeanImt(grownLeaves).root
		const grown = {
			...recordOf(8n),
			root: combineRoots(grownRoot, 0n),
			priorRoot: combineRoots(poolRoot, 0n),
			poolRoot: grownRoot,
			poolSize: 3n,
		}
		r.post(41, 1_200, grown)
		const view = await r.port.current()
		await expect(r.port.check(view, 11n)).resolves.toMatchObject({ state: "ACTIVE" })
		// 33 came in with 8: 7's lists cannot refuse it, so it reads as loading until 8's lists are.
		await expect(r.port.check(view, 33n)).rejects.toMatchObject({ code: "LIST_LOADING" })
		r.s.snapshots.set(
			8n,
			serializeAspSnapshot({ sequence: 8n, poolRoot: grownRoot, birthRoot: 0n, poolLeaves: grownLeaves, birthLeaves: [] }),
		)
		await r.port.load()
		await expect(r.port.check(view, 33n)).resolves.toMatchObject({ state: "ACTIVE" })
		await expect(r.port.check(view, 44n)).resolves.toEqual({ state: "ABSENT" })
		// A removal retires 8's root: its lists answer nothing for 9 until 9's are loaded.
		r.post(42, 1_300, { ...recordOf(9n), priorRoot: 0n })
		await expect(r.port.check(await r.port.current(), 11n)).rejects.toMatchObject({ code: "LIST_LOADING" })
		expect(r.s.bot).toEqual(["/v1/snapshots/7", "/v1/snapshots/8"])
	})

	test("refuses a block answer whose hash or time is not in the node's exact form, reading no record", async () => {
		const forms: [string, unknown][] = [
			[`${hash(40)}0`, 1_500],
			[`x${hash(40)}`, 1_500],
			[hash(40), " 1500"],
			[hash(40), "1500 "],
		]
		for (const [h, timestamp] of forms) {
			const r = rig()
			r.s.blocks.set(h, { timestamp: timestamp as number, record: recordOf(7n) })
			r.s.tip = h
			await expect(r.port.current(), `${h} ${timestamp}`).rejects.toThrow("unexpected answer")
			expect(r.s.rpc.map((q) => q.method)).toEqual(["node_getBlockData"])
		}
	})

	test("refuses a node answer that is not ok, whatever its body says, and reads no record", async () => {
		const block = { result: { blockHash: hash(40), header: { globalVariables: { timestamp: 1_500 } } } }
		const asked: unknown[] = []
		const failing = (async (url: string) => {
			asked.push(url)
			return Response.json(block, { status: 503 })
		}) as typeof fetch
		vi.stubGlobal("fetch", failing)
		const port = stackAllowList({
			nodeUrl: NODE,
			registry: REGISTRY,
			botUrl: BOT,
			timer: virtualTimer(),
			worker: workers().factory,
			fetch: failing,
		})
		await expect(port.current()).rejects.toThrow("node_getBlockData: HTTP 503")
		expect(asked).toHaveLength(1)
	})

	test("the same roots under a new sequence cost no download, no load and no progress", async () => {
		const r = rig()
		r.s.snapshots.set(7n, body(7n))
		const progress: unknown[] = []
		r.port.onProgress((p) => progress.push(p))
		r.post(40, 1_100, recordOf(7n))
		expect(await r.port.load()).toBe(true)
		// The download and the tree build reach the listeners from the start, and the load ends by clearing them.
		expect(progress[0]).toEqual({ hashed: 0, total: 0 })
		expect(progress).toContainEqual(expect.objectContaining({ hashed: 1 }))
		expect(progress.at(-1)).toBeNull()
		const reported = progress.length
		r.post(41, 1_400, recordOf(8n, 1_300n))
		expect(await r.port.load()).toBe(false)
		const reposted = await r.port.current()
		await expect(r.port.check(reposted, 22n)).resolves.toMatchObject({ state: "ACTIVE" })
		// In neither list, and the empty birth list builds no tree either.
		await expect(r.port.check(reposted, 33n)).resolves.toEqual({ state: "ABSENT" })
		expect([r.s.bot, r.w.loads(), r.w.made.length]).toEqual([["/v1/snapshots/7"], 1, 1])
		// Checks of a loaded list whose tree is built show nothing, so the page has no line to flash.
		expect(progress).toHaveLength(reported)
	})

	test("a load shows its trees' builds, and checks of the lists it loaded show nothing", async () => {
		const r = rig()
		const birthLeaves = [33n, 44n].map(aspLeaf).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
		const birthRoot = buildLeanImt(birthLeaves).root
		const record = { ...recordOf(7n), root: combineRoots(poolRoot, birthRoot), birthRoot, birthSize: 2n }
		r.s.snapshots.set(7n, serializeAspSnapshot({ sequence: 7n, poolRoot, birthRoot, poolLeaves, birthLeaves }))
		r.post(40, 1_100, record)
		const progress: unknown[] = []
		r.port.onProgress((p) => progress.push(p))
		await r.port.load()
		expect(progress).toEqual([{ hashed: 0, total: 0 }, { hashed: 1, total: 1 }, { hashed: 1, total: 1 }, null])
		const view = { record, nowSec: 1_100n }
		for (const label of [11n, 44n, 33n]) await expect(r.port.check(view, label)).resolves.toMatchObject({ state: "ACTIVE" })
		expect([progress.length, r.w.loads()]).toEqual([4, 1])
	})

	test("a load the worker takes minutes to verify is not cut, and its lists answer once it ends", async () => {
		const r = rig({ holdLoads: true })
		r.s.snapshots.set(7n, body(7n))
		r.post(40, 1_100, recordOf(7n))
		const loading = r.port.load()
		await vi.waitFor(() => expect(r.w.loads()).toBe(1))
		// Past every bound the page sets near a load: the download's idle and total limits, the quiet moment.
		r.timer.advance(600_000)
		await flush()
		r.w.made[0]?.releaseLoads()
		await expect(loading).resolves.toBe(true)
		await expect(r.port.check({ record: recordOf(7n), nowSec: 1_100n }, 11n)).resolves.toMatchObject({ state: "ACTIVE" })
	})

	test("a check of a loaded list that runs on shows, with its Cancel, after a quiet moment", async () => {
		const r = rig({ hold: true })
		r.s.snapshots.set(7n, body(7n))
		r.post(40, 1_100, recordOf(7n))
		await r.port.load()
		const view = { record: recordOf(7n), nowSec: 1_100n }
		const checks = () => r.w.made[0]?.requests.filter((q) => q.kind === "check").length
		const first = r.port.check(view, 11n)
		await vi.waitFor(() => expect(checks()).toBe(1))
		r.w.made[0]?.release()
		await first
		const progress: unknown[] = []
		r.port.onProgress((p) => progress.push(p))
		const second = r.port.check(view, 22n)
		await vi.waitFor(() => expect(checks()).toBe(2))
		r.timer.advance(249)
		await flush()
		expect(progress).toEqual([])
		r.timer.advance(1)
		await vi.waitFor(() => expect(progress).toEqual([{ hashed: 0, total: 0 }]))
		r.w.made[0]?.release()
		await expect(second).resolves.toMatchObject({ state: "ACTIVE" })
		expect(progress).toEqual([{ hashed: 0, total: 0 }, null])
	})

	test("after a 404 reads the latest record and retries once, with its sequence", async () => {
		const r = rig()
		r.post(40, 1_100, recordOf(7n))
		r.s.snapshots.set(9n, body(9n))
		r.s.afterBot = () => r.post(41, 1_500, recordOf(9n, 1_400n))
		expect(await loadEnd(r)).toBeNull()
		expect(r.s.bot).toEqual(["/v1/snapshots/7", "/v1/snapshots/9"])
		await expect(r.port.check(await r.port.current(), 11n)).resolves.toMatchObject({ state: "ACTIVE" })
		r.s.snapshots.clear()
		r.port.forget()
		expect(await loadEnd(r)).toBe("LIST_UNAVAILABLE")
		expect(r.s.bot.slice(2)).toEqual(["/v1/snapshots/9", "/v1/snapshots/9"])
		// Its labels read as unavailable, not as loading, and the next load tries again at once.
		await expect(r.port.check(await r.port.current(), 11n)).rejects.toMatchObject({ code: "LIST_UNAVAILABLE", retryInMs: 0 })
		expect(await loadEnd(r)).toBe("LIST_UNAVAILABLE")
		expect(r.s.bot).toHaveLength(6)
		r.s.snapshots.set(9n, body(9n))
		expect(await loadEnd(r)).toBeNull()
		await expect(r.port.check(await r.port.current(), 11n)).resolves.toMatchObject({ state: "ACTIVE" })
	})

	test("a 404 after the record moved to other lists loads nothing and holds nothing, so the next load reads the new record", async () => {
		const r = rig()
		// A post that retires drops the old body at once.
		const moved = [11n, 33n].map(aspLeaf)
		const movedRoot = buildLeanImt(moved).root
		r.post(40, 1_100, recordOf(7n))
		r.s.afterBot = () => r.post(41, 1_500, { ...recordOf(9n), poolRoot: movedRoot, root: combineRoots(movedRoot, 0n) })
		expect(await loadEnd(r)).toBeNull()
		expect(r.s.bot).toEqual(["/v1/snapshots/7"])
		await expect(r.port.loaded()).resolves.toMatchObject({ view: null })
		r.s.snapshots.set(
			9n,
			serializeAspSnapshot({ sequence: 9n, poolRoot: movedRoot, birthRoot: 0n, poolLeaves: moved, birthLeaves: [] }),
		)
		expect(await loadEnd(r)).toBeNull()
		await expect(r.port.check(await r.port.current(), 33n)).resolves.toMatchObject({ state: "ACTIVE" })
		expect(r.s.bot).toEqual(["/v1/snapshots/7", "/v1/snapshots/9"])
	})

	test.each([
		["being reset", 9n, "LIST_RESETTING"],
		["never posted", 0n, "LIST_NOT_POSTED"],
	])("a record with no list, %s, loads nothing and fails every check at once with nothing fetched or held", async (_, sequence, code) => {
		const r = rig()
		const none: RootRecord = {
			sequence,
			root: 0n,
			priorRoot: 0n,
			poolRoot: 0n,
			birthRoot: 0n,
			l1Block: 0n,
			rootTime: 0n,
			poolSize: 0n,
			birthSize: 0n,
		}
		r.post(40, 1_100, none)
		expect(await loadEnd(r)).toBeNull()
		for (const nowSec of [1_100n, 1_100n, 1_200n])
			await expect(r.port.check({ record: none, nowSec }, 11n)).rejects.toMatchObject({ code, retryInMs: 0 })
		expect([r.s.bot, r.w.made]).toEqual([[], []])
		r.s.snapshots.set(10n, body(10n))
		r.post(41, 1_200, recordOf(10n))
		await r.port.load()
		await expect(r.port.check({ record: recordOf(10n), nowSec: 1_200n }, 11n)).resolves.toMatchObject({ state: "ACTIVE" })
	})

	test("a 404 whose latest record is a clear reads as being reset, holding nothing", async () => {
		const r = rig()
		const clear = {
			sequence: 8n,
			root: 0n,
			priorRoot: 0n,
			poolRoot: 0n,
			birthRoot: 0n,
			l1Block: 0n,
			rootTime: 0n,
			poolSize: 0n,
			birthSize: 0n,
		}
		r.post(40, 1_100, recordOf(7n))
		r.s.afterBot = () => r.post(41, 1_500, clear)
		expect(await loadEnd(r)).toBe("LIST_RESETTING")
		expect(await loadEnd(r)).toBeNull()
		await expect(r.port.check({ record: clear, nowSec: 1_500n }, 11n)).rejects.toMatchObject({ code: "LIST_RESETTING", retryInMs: 0 })
		expect([r.s.bot, r.w.made]).toEqual([["/v1/snapshots/7"], []])
	})

	test.each([
		["returns other lists", () => {}],
		["fails", (r: ReturnType<typeof rig>) => r.s.blocks.delete(hash(41))],
	])("a Cancel during the 404 fallback's record read is a held cancel when the read %s", async (_, then) => {
		const r = rig()
		r.post(40, 1_100, recordOf(7n))
		r.s.afterBot = () => {
			r.post(41, 1_500, { ...recordOf(9n, 1_400n), root: combineRoots(poolRoot + 1n, 0n), poolRoot: poolRoot + 1n })
			r.s.afterBlockData = () => {
				then(r)
				r.port.cancel()
			}
		}
		const view = { record: recordOf(7n), nowSec: 1_100n }
		expect(await loadEnd(r)).toBe("LIST_CANCELLED")
		await expect(r.port.check(view, 11n)).rejects.toMatchObject({ code: "LIST_CANCELLED", retryInMs: 0 })
		r.post(42, 1_600, recordOf(7n))
		expect(await loadEnd(r)).toBe("LIST_CANCELLED")
		expect(r.s.bot).toEqual(["/v1/snapshots/7"])
	})

	test("a Cancel while the 404 fallback's record read is still pending answers at once", async () => {
		const r = rig()
		r.post(40, 1_100, recordOf(7n))
		let reads = 0
		r.s.afterBot = () => {
			r.s.holdNode = true
			reads = r.s.rpc.length
		}
		const loading = loadEnd(r)
		await vi.waitFor(() => expect(r.s.rpc.length).toBeGreaterThan(reads || Number.POSITIVE_INFINITY))
		r.port.cancel()
		await expect(loading).resolves.toBe("LIST_CANCELLED")
		expect(r.s.bot).toEqual(["/v1/snapshots/7"])
	})

	test("after a 404 fetches nothing more when the latest record keeps the roots but commits to another length", async () => {
		const r = rig()
		r.post(40, 1_100, recordOf(7n))
		r.s.afterBot = () => r.post(41, 1_500, { ...recordOf(9n, 1_400n), poolSize: 3n })
		const longer = JSON.parse(body(9n)) as { poolLeaves: string[] }
		r.s.snapshots.set(9n, JSON.stringify({ ...longer, poolLeaves: [...longer.poolLeaves, String(aspLeaf(33n))] }))
		// Other lists, by length: the record read is no longer the posted one.
		expect(await loadEnd(r)).toBeNull()
		expect(r.s.bot).toEqual(["/v1/snapshots/7"])
		await expect(r.port.loaded()).resolves.toMatchObject({ view: null })
	})

	test("a list that does not match the chain is loaded again only once its backoff has passed, each twice the last", async () => {
		const r = rig()
		r.s.snapshots.set(7n, body(7n, poolRoot + 1n))
		r.post(40, 1_100, recordOf(7n))
		const view = { record: recordOf(7n), nowSec: 1_100n }
		expect(await loadEnd(r)).toBe("LIST_MISMATCH")
		await expect(r.port.check(view, 11n)).rejects.toMatchObject({ code: "LIST_MISMATCH", retryInMs: 5_000 })
		r.timer.advance(4_999)
		expect(await loadEnd(r)).toBe("LIST_MISMATCH")
		expect(r.s.bot).toHaveLength(1)
		// Check again lifts only a stop.
		expect(r.port.checkAgain(view)).toBe(false)
		r.timer.advance(1)
		expect(await loadEnd(r)).toBe("LIST_MISMATCH")
		expect(r.s.bot).toHaveLength(2)
		await expect(r.port.check(view, 11n)).rejects.toMatchObject({ code: "LIST_MISMATCH", retryInMs: 10_000 })
	})

	test("a list refused for its length holds only that record's lists: a record with the same roots and the list's length loads at once", async () => {
		const r = rig()
		r.s.snapshots.set(7n, body(7n))
		r.s.snapshots.set(8n, body(8n))
		r.post(40, 1_100, { ...recordOf(7n), poolSize: 3n })
		expect(await loadEnd(r)).toBe("LIST_MISMATCH")
		r.post(41, 1_400, recordOf(8n, 1_300n))
		expect(await loadEnd(r)).toBeNull()
		await expect(r.port.check(await r.port.current(), 11n)).resolves.toMatchObject({ state: "ACTIVE" })
		expect(r.s.bot).toEqual(["/v1/snapshots/7", "/v1/snapshots/8"])
	})

	test("a list that declares the record's roots but whose leaves build another never answers absent", async () => {
		const r = rig()
		const whole = JSON.parse(body(7n)) as { poolLeaves: string[] }
		r.s.snapshots.set(7n, JSON.stringify({ ...whole, poolLeaves: [whole.poolLeaves[0], String(aspLeaf(55n))] }))
		r.post(40, 1_100, recordOf(7n))
		const view = { record: recordOf(7n), nowSec: 1_100n }
		expect(await loadEnd(r)).toBe("LIST_MISMATCH")
		await expect(r.port.check(view, 22n)).rejects.toMatchObject({ code: "LIST_MISMATCH" })
		r.timer.advance(5_000)
		expect(await loadEnd(r)).toBe("LIST_MISMATCH")
		await expect(r.port.check(view, 22n)).rejects.toMatchObject({ code: "LIST_MISMATCH" })
		expect(r.s.bot).toHaveLength(2)
	})

	test("Cancel ends the worker and the running check; the stopped list waits for a Check again", async () => {
		const r = rig({ hold: true })
		r.s.snapshots.set(7n, body(7n))
		r.post(40, 1_100, recordOf(7n))
		await r.port.load()
		const view = { record: recordOf(7n), nowSec: 1_100n }
		const held = handled(r.port.check(view, 11n))
		const queued = handled(r.port.check(view, 22n))
		const other = handled(r.port.check({ record: { ...recordOf(8n), poolSize: 3n }, nowSec: 1_100n }, 11n))
		await vi.waitFor(() => expect(r.w.made[0]?.requests.some((q) => q.kind === "check")).toBe(true))
		r.port.cancel()
		await expect(held).rejects.toMatchObject({ code: "LIST_CANCELLED" })
		await expect(queued).rejects.toMatchObject({ code: "LIST_CANCELLED" })
		await expect(other).rejects.toMatchObject({ code: "LIST_CANCELLED" })
		expect(r.w.made[0]?.terminated).toBe(true)
		await expect(r.port.check(view, 11n)).rejects.toMatchObject({ code: "LIST_CANCELLED", retryInMs: 0 })
		expect(await loadEnd(r)).toBe("LIST_CANCELLED")
		expect(r.s.bot).toHaveLength(1)
		expect(r.port.checkAgain(view)).toBe(true)
		expect(r.port.checkAgain(view), "nothing left to lift").toBe(false)
		expect(await loadEnd(r)).toBeNull()
		// The snapshot kept loads the new worker, verified again there, with nothing asked of the bot.
		expect([r.s.bot.length, r.w.made[1]?.requests.map((q) => q.kind)]).toEqual([1, ["load"]])
		const again = r.port.check(view, 11n)
		await vi.waitFor(() => expect(r.w.made[1]?.requests.map((q) => q.kind)).toEqual(["load", "check"]))
		r.w.made[0]?.release()
		r.w.made[0]?.crash()
		expect(await Promise.race([again.then(String, String), flush().then(() => "pending")])).toBe("pending")
	})

	test("a worker that dies fails its check as unavailable and drops the lists, so the next load starts a new one", async () => {
		const r = rig({ hold: true })
		r.s.snapshots.set(7n, body(7n))
		r.post(40, 1_100, recordOf(7n))
		await r.port.load()
		const view = { record: recordOf(7n), nowSec: 1_100n }
		const held = handled(r.port.check(view, 11n))
		const queued = handled(r.port.check(view, 22n))
		await vi.waitFor(() => expect(r.w.made[0]?.requests.some((q) => q.kind === "check")).toBe(true))
		r.w.made[0]?.crash()
		await expect(held).rejects.toMatchObject({ code: "LIST_UNAVAILABLE" })
		expect(r.w.made[0]?.terminated).toBe(true)
		await expect(queued).rejects.toMatchObject({ code: "LIST_UNAVAILABLE" })
		expect(await loadEnd(r)).toBeNull()
		expect([r.w.made.length, r.s.bot.length]).toEqual([2, 1])
	})

	test("a private send's record check is the worker's: the page posts the text as served, runs none of it, and returns the answer", async () => {
		const r = rig({ hold: true })
		r.post(40, Number(TIP), recordOf(7n))
		const check: RecordCheck = { text: served(), trust: TRUST, tipSec: TIP, label: 2n }
		const runs = recordChecks.runs
		const answer = r.port.checkRecord({ text: check.text, trust: TRUST, label: 2n })
		await vi.waitFor(() => expect(r.w.made[0]?.requests).toEqual([{ kind: "record", check }]))
		expect(recordChecks.runs).toBe(runs)
		r.w.made[0]?.release()
		await expect(answer).resolves.toMatchObject({ result: { ok: true, checked: { path: { index: 1 } } } })
		expect(recordChecks.runs).toBe(runs + 1)
	})

	test.each([
		[
			"a worker that dies says the check could not run, never that the record is bad",
			"LIST_UNAVAILABLE",
			(r: Rig) => r.w.made[0]?.crash(),
		],
		["Cancel ends it as it ends a list check", "LIST_CANCELLED", (r: Rig) => r.port.cancel()],
	])("a record check under way: %s", async (_, code, stop) => {
		const r = rig({ hold: true })
		r.post(40, Number(TIP), recordOf(7n))
		const answer = r.port.checkRecord({ text: served(), trust: TRUST, label: 2n })
		await vi.waitFor(() => expect(r.w.made[0]?.requests.map((q) => q.kind)).toEqual(["record"]))
		stop(r)
		await expect(answer).rejects.toMatchObject({ code })
		expect(r.w.made[0]?.terminated).toBe(true)
	})

	test("a record check reads the tip when its turn comes, so one queued behind a list check is judged at that tip", async () => {
		const r = rig({ hold: true })
		r.s.snapshots.set(7n, body(7n))
		r.post(40, 1_500, recordOf(7n))
		await r.port.load()
		const list = r.port.check({ record: recordOf(7n), nowSec: 1_500n }, 11n)
		const record = r.port.checkRecord({ text: served(), trust: TRUST, label: 2n })
		await vi.waitFor(() => expect(r.w.made[0]?.requests.map((q) => q.kind)).toEqual(["load", "check"]))
		r.post(41, Number(TIP), recordOf(7n))
		r.w.made[0]?.release()
		await expect(list).resolves.toMatchObject({ state: "ACTIVE" })
		await vi.waitFor(() => expect(r.w.made[0]?.requests.at(-1)).toMatchObject({ kind: "record", check: { tipSec: TIP } }))
		r.w.made[0]?.release()
		await expect(record).resolves.toMatchObject({ view: { nowSec: TIP }, result: { ok: true } })
	})

	test.each([
		["the tip cannot be read", false],
		["the worker cannot take the request", true],
	])("a record check where %s says the check could not run, not the error as it came", async (_, tip) => {
		const c = chain()
		vi.stubGlobal("fetch", c.fetchFn)
		if (tip) c.post(40, 1_500, recordOf(7n))
		const post = vi.fn(() => {
			throw new DOMException("could not clone", "DataCloneError")
		})
		const worker = (): JobWorker => ({ post, onReply() {}, onError() {}, terminate() {} })
		const port = stackAllowList({ nodeUrl: NODE, registry: REGISTRY, botUrl: BOT, timer: virtualTimer(), worker, fetch: c.fetchFn })
		await expect(port.checkRecord({ text: served(), trust: TRUST, label: 2n })).rejects.toMatchObject({ code: "LIST_UNAVAILABLE" })
		expect(post).toHaveBeenCalledTimes(tip ? 1 : 0)
	})

	test("a Cancel during a record check's tip read ends the node's request, asks nothing more, and the next check runs", async () => {
		const r = rig()
		r.post(40, Number(TIP), recordOf(7n))
		r.s.holdNode = true
		const stopped = r.port.checkRecord({ text: served(), trust: TRUST, label: 2n })
		await vi.waitFor(() => expect(r.s.rpc).toHaveLength(1))
		r.port.cancel()
		await expect(stopped).rejects.toMatchObject({ code: "LIST_CANCELLED" })
		expect(r.s.signals[0]?.aborted).toBe(true)
		await flush()
		expect([r.s.rpc.length, r.w.made.length]).toEqual([1, 0])
		r.s.holdNode = false
		await expect(r.port.checkRecord({ text: served(), trust: TRUST, label: 2n })).resolves.toMatchObject({ result: { ok: true } })
	})

	test("a Cancel ends a record check queued behind a list check before it reads the tip or reaches the worker", async () => {
		const r = rig({ hold: true })
		r.s.snapshots.set(7n, body(7n))
		r.post(40, 1_500, recordOf(7n))
		await r.port.load()
		const reads = r.s.rpc.length
		const list = r.port.check({ record: recordOf(7n), nowSec: 1_500n }, 11n)
		const record = r.port.checkRecord({ text: served(), trust: TRUST, label: 2n })
		await vi.waitFor(() => expect(r.w.made[0]?.requests.map((q) => q.kind)).toEqual(["load", "check"]))
		expect(r.s.rpc).toHaveLength(reads)
		r.port.cancel()
		await expect(list).rejects.toMatchObject({ code: "LIST_CANCELLED" })
		await expect(record).rejects.toMatchObject({ code: "LIST_CANCELLED" })
		expect([r.s.rpc.length, r.w.made.flatMap((w) => w.requests).some((q) => q.kind === "record")]).toEqual([reads, false])
	})

	test("a worker that dies between checks has the lists loaded into the next one by the next load", async () => {
		const r = rig()
		r.s.snapshots.set(7n, body(7n))
		r.post(40, 1_100, recordOf(7n))
		await r.port.load()
		const view = { record: recordOf(7n), nowSec: 1_100n }
		await expect(r.port.check(view, 11n)).resolves.toMatchObject({ state: "ACTIVE" })
		r.w.made[0]?.crash()
		await expect(r.port.check(view, 22n)).rejects.toMatchObject({ code: "LIST_LOADING" })
		await r.port.load()
		await expect(r.port.check(view, 22n)).resolves.toMatchObject({ state: "ACTIVE" })
		expect([r.s.bot.length, r.w.made[1]?.requests.map((q) => q.kind)]).toEqual([1, ["load", "check"]])
	})

	test("Cancel also ends a download still under way, and the stop does not lengthen the list's next backoff", async () => {
		const r = rig()
		r.s.holdBot = true
		r.post(40, 1_100, recordOf(7n))
		const view = { record: recordOf(7n), nowSec: 1_100n }
		const downloading = loadEnd(r)
		await vi.waitFor(() => expect(r.s.bot).toHaveLength(1))
		r.port.cancel()
		await expect(downloading).resolves.toBe("LIST_CANCELLED")
		expect(r.w.made).toEqual([])
		r.s.holdBot = false
		r.s.snapshots.set(7n, body(7n, poolRoot + 1n))
		expect(r.port.checkAgain(view)).toBe(true)
		expect(await loadEnd(r)).toBe("LIST_MISMATCH")
		await expect(r.port.check(view, 11n)).rejects.toMatchObject({ code: "LIST_MISMATCH", retryInMs: 5_000 })
	})

	test("a worker that answers a check without a result fails it as unavailable, and one that cannot start fails the load", async () => {
		const r = rig()
		r.s.snapshots.set(7n, body(7n))
		r.post(40, 1_100, recordOf(7n))
		const loose = (): JobWorker => {
			let reply: Parameters<JobWorker["onReply"]>[0] = () => {}
			return {
				post: () => queueMicrotask(() => reply({ kind: "loaded" })),
				onReply: (f) => {
					reply = f
				},
				onError() {},
				terminate() {},
			}
		}
		const broken = (): JobWorker => {
			throw new Error("no worker")
		}
		const portOf = (worker: () => JobWorker) =>
			stackAllowList({ nodeUrl: NODE, registry: REGISTRY, botUrl: BOT, timer: r.timer, worker, fetch: r.fetchFn })
		const answering = portOf(loose)
		await answering.load()
		await expect(answering.check({ record: recordOf(7n), nowSec: 1_100n }, 11n)).rejects.toMatchObject({ code: "LIST_UNAVAILABLE" })
		const unstarted = portOf(broken)
		const ended = unstarted.nextLoad(0)
		await unstarted.load()
		await expect(ended).resolves.toBe("LIST_UNAVAILABLE")
	})
})

describe("a checked send and the list server", () => {
	const grownLeaves = [11n, 22n, 33n].map(aspLeaf)
	const grownRoot = buildLeanImt(grownLeaves).root
	/** Record 8 adds label 33 to record 7's pool list, so 7's root is its prior. */
	const grown = (sequence: bigint): RootRecord => ({
		...recordOf(sequence, 1_400n),
		root: combineRoots(grownRoot, 0n),
		priorRoot: combineRoots(poolRoot, 0n),
		poolRoot: grownRoot,
		poolSize: 3n,
	})
	const hooks = { epoch: 0, handoff() {} }

	test("the lists loaded stay usable while a later load runs and once it fails, so a send goes on without waiting", async () => {
		const r = rig()
		r.post(40, 1_500, recordOf(7n))
		r.s.snapshots.set(7n, body(7n))
		await r.port.load()
		const send = (waiting = vi.fn()) =>
			checkedSend(r.port, [11n], { ...hooks, waiting }, async () => ({ txHash: hash(1) }) as never).then(() => waiting)
		r.post(41, 1_600, grown(8n))
		// 8's snapshot declares another root, so its load fails; 7's lists still prove against 8 as its prior.
		r.s.snapshots.set(8n, body(8n, poolRoot + 1n))
		const loading = r.port.load()
		expect((await send()).mock.calls).toEqual([])
		await loading
		await expect(r.port.check(await r.port.current(), 33n)).rejects.toMatchObject({ code: "LIST_MISMATCH" })
		expect((await send()).mock.calls).toEqual([])
		expect(r.s.bot).toEqual(["/v1/snapshots/7", "/v1/snapshots/8"])
	})

	test("forget ends a load under way and drops the lists, the snapshot kept and the stop it caused", async () => {
		const r = rig()
		r.post(40, 1_500, recordOf(7n))
		r.s.snapshots.set(7n, body(7n))
		await r.port.load()
		r.port.forget()
		await expect(r.port.loaded()).resolves.toMatchObject({ view: null })
		expect(await loadEnd(r)).toBeNull()
		r.port.forget()
		r.post(41, 1_600, recordOf(8n))
		r.s.holdBot = true
		const loading = loadEnd(r)
		await vi.waitFor(() => expect(r.s.bot).toHaveLength(3))
		r.port.forget()
		await expect(loading).resolves.toBe("LIST_CANCELLED")
		r.s.holdBot = false
		r.s.snapshots.set(8n, body(8n))
		expect(await loadEnd(r)).toBeNull()
		expect(r.s.bot).toEqual(["/v1/snapshots/7", "/v1/snapshots/7", "/v1/snapshots/8", "/v1/snapshots/8"])
	})

	test("a send asks the list server for nothing, after a post the page has not loaded yet", async () => {
		const r = rig()
		r.post(40, 1_500, recordOf(7n))
		r.s.snapshots.set(7n, body(7n))
		await r.port.load()
		r.post(41, 1_600, grown(8n))
		r.s.snapshots.set(
			8n,
			serializeAspSnapshot({ sequence: 8n, poolRoot: grownRoot, birthRoot: 0n, poolLeaves: grownLeaves, birthLeaves: [] }),
		)
		const before = [...r.s.bot]
		await checkedSend(r.port, [11n], hooks, async () => ({ txHash: hash(1) }) as never).catch(() => {})
		expect(r.s.bot).toEqual(before)
	})

	/** `leaves` as one pool list at `sequence`, its snapshot served, declaring `declared` for its root. */
	const listOf = (r: Rig, sequence: bigint, leaves: bigint[], priorRoot: bigint, declared?: bigint) => {
		const hashed = leaves.map(aspLeaf)
		const root = buildLeanImt(hashed).root
		const text = serializeAspSnapshot({ sequence, poolRoot: root, birthRoot: 0n, poolLeaves: hashed, birthLeaves: [] })
		r.s.snapshots.set(sequence, JSON.stringify({ ...JSON.parse(text), poolRoot: String(declared ?? root) }))
		return { ...recordOf(sequence), root: combineRoots(root, 0n), priorRoot, poolRoot: root, poolSize: BigInt(leaves.length) }
	}
	const LABELS = [11n, 33n, 44n, 55n]

	/** Lets every answer already due reach the page: the rig's node, bot and workers answer within a few turns. */
	const settle = async () => {
		for (let i = 0; i < 8; i++) await flush()
	}

	/**
	 * Each request to the bot over a session, with its time: at each poll the page's background load, then the post that
	 * lands then, if any, and `act` right after it, ahead of the next load. 7 is the first post; 8 adds 33 and 9 adds
	 * 44; 10 drops 22 and serves a list that does not match until poll 17. Label 55 is never listed.
	 */
	async function session(act: (r: Rig, poll: number, signal: AbortSignal) => unknown, o: { hold?: boolean } = {}) {
		const r = rig(o)
		const stop = new AbortController()
		const posts: Record<number, () => RootRecord> = {
			0: () => listOf(r, 7n, [11n, 22n], 0n),
			4: () => listOf(r, 8n, [11n, 22n, 33n], combineRoots(poolRoot, 0n)),
			8: () => listOf(r, 9n, [11n, 22n, 33n, 44n], r.s.blocks.get(r.s.tip)?.record.root ?? 0n),
			12: () => listOf(r, 10n, [11n, 33n, 44n], 0n, 1n),
			17: () => listOf(r, 10n, [11n, 33n, 44n], 0n),
		}
		const acts: Promise<unknown>[] = []
		for (let poll = 0; poll < 22; poll++) {
			// Not awaited: a load whose snapshot waits behind a check in the worker must not hold up the next poll.
			void r.port.load()
			await settle()
			const posted = posts[poll]?.()
			if (posted && poll !== 17) r.post(40 + poll, 1_000 + poll * 6, posted)
			acts.push(Promise.resolve(act(r, poll, stop.signal)).catch(() => {}))
			await settle()
			r.timer.advance(POLL_MS)
		}
		stop.abort()
		for (const w of r.w.made) w.release()
		await Promise.all(acts)
		return r.s.bot.map((url, i) => `${r.s.botAt[i]} ${url}`)
	}

	/** Polls of a session: the time each one runs at. */
	const at = (poll: number) => poll * POLL_MS

	test("the times of the page's requests to the list server are the same whatever the user does", async () => {
		const idle = await session(() => {})
		expect(idle).toEqual([
			`${at(1)} /v1/snapshots/7`,
			`${at(5)} /v1/snapshots/8`,
			`${at(9)} /v1/snapshots/9`,
			// The failed load is tried again as its backoff passes: 5 s, then 10, then 20.
			`${at(13)} /v1/snapshots/10`,
			`${at(14)} /v1/snapshots/10`,
			`${at(16)} /v1/snapshots/10`,
			`${at(20)} /v1/snapshots/10`,
		])
		const outcomes: string[] = []
		const sending = await session((r, poll, signal) => {
			const label = LABELS[poll % LABELS.length] as bigint
			return checkedSend(r.port, [label], { ...hooks, signal }, async () => ({ txHash: hash(poll) }) as never).then(
				() => outcomes.push(`${poll} ${label} sent`),
				(err: { code?: string }) => outcomes.push(`${poll} ${label} ${err.code}`),
			)
		})
		const refreshing = await session(async (r) => {
			const view = await r.port.current()
			for (const label of LABELS) await r.port.check(view, label).catch(() => {})
		})
		// A private send's record check that holds the worker from poll 3 to poll 8, across the post of 8.
		const slow = await session(
			(r, poll) => {
				if (poll === 3) return r.port.checkRecord({ text: served(), trust: TRUST, label: 2n })
				if (poll === 8) r.w.made[0]?.release()
			},
			{ hold: true },
		)
		// A label check stopped with Cancel at poll 6, then Check again at poll 7.
		const stopped = await session(
			(r, poll) => {
				if (poll === 6) {
					const checking = r.port.current().then((view) => r.port.check(view, 11n))
					return settle().then(() => {
						r.port.cancel()
						return checking
					})
				}
				if (poll === 7) return r.port.current().then((view) => r.port.checkAgain(view))
			},
			{ hold: true },
		)
		// The worker dies between checks at poll 6.
		const crashed = await session((r, poll) => {
			if (poll === 6) r.w.made.at(-1)?.crash()
		})
		expect({ sending, refreshing, slow, stopped, crashed }).toEqual({
			sending: idle,
			refreshing: idle,
			slow: idle,
			stopped: idle,
			crashed: idle,
		})
		// A send waits for the lists a record needs, goes on at once past a post that only added, and ends with a load
		// that fails.
		expect(outcomes.filter((o) => /^(0|4|5|6|12|19|20) /.test(o))).toEqual([
			"0 11 sent",
			"4 11 sent",
			"5 33 sent",
			"6 44 LABEL_ABSENT",
			"12 11 LIST_MISMATCH",
			"19 55 LABEL_ABSENT",
			"20 11 sent",
		])
	})
})
