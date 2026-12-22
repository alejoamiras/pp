import { aspLeaf, buildLeanImt, combineRoots } from "@pp/bridge-spec"
import { RECORD_LAYOUT, type RootRecord, serializeAspSnapshot } from "@pp/label-paths"
import { afterEach, describe, expect, test, vi } from "vitest"
import { served, TIP, TRUST } from "../../test-utils/asp-record"
import { virtualTimer } from "../../test-utils/timer"
import type { AllowListView, RecordCheck } from "../ports"
import { type JobWorker, stackAllowList } from "./allow-list"
import { snapshotJobs } from "./snapshot-jobs"
import type { JobRequest } from "./snapshot-protocol"
import { handled } from "../../test-utils/handled"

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
function chain() {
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
		/** Runs once, right after a block-data answer: a new block can land between the two reads. */
		afterBlockData: null as (() => void) | null,
	}
	const field = (v: bigint) => `0x${v.toString(16)}`
	const fetchFn = (async (url: string, init?: RequestInit) => {
		if (url.startsWith(BOT)) {
			s.bot.push(url.slice(BOT.length))
			if (s.holdBot) return new Promise<Response>(() => {})
			const text = snapshots.get(BigInt(url.split("/").at(-1) as string))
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
	const c = chain()
	const w = workers(o)
	const timer = virtualTimer()
	vi.stubGlobal("fetch", c.fetchFn)
	const port = stackAllowList({ nodeUrl: NODE, registry: REGISTRY, botUrl: BOT, timer, worker: w.factory, fetch: c.fetchFn })
	return { ...c, w, timer, port }
}

type Rig = ReturnType<typeof rig>

afterEach(() => void vi.unstubAllGlobals())

const flush = () => new Promise((r) => setTimeout(r, 0))

describe("the stack's allow list", () => {
	test("reads the record and its time at one block hash, and fetches the snapshot that record names", async () => {
		const r = rig()
		r.post(40, 1_500, recordOf(7n))
		r.s.snapshots.set(7n, body(7n))
		// Block 41 lands between the time read and the record read: only a read pinned to 40 still sees 7.
		r.s.afterBlockData = () => r.post(41, 1_600, recordOf(8n))
		const view = await r.port.current()
		expect(view).toEqual({ record: recordOf(7n), nowSec: 1_500n })
		const storage = r.s.rpc.filter((q) => q.method === "node_getPublicStorageAt")
		expect(storage).toHaveLength(9)
		for (const q of storage) expect(q.params[0]).toEqual({ number: 40, hash: hash(40) })
		await expect(r.port.check(view, 11n)).resolves.toMatchObject({ state: "ACTIVE" })
		expect(r.s.bot).toEqual(["/v1/snapshots/7"])
		// A check reads no time: no record ages out.
		const check = r.w.made[0]?.requests.find((q) => q.kind === "check")
		expect(Object.keys(check ?? {}).sort()).toEqual(["key", "kind", "label", "record"])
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
		await r.port.check({ record: recordOf(7n), nowSec: 1_100n }, 11n)
		// The download and the tree build reach the listeners from the start, and the check ends by clearing them.
		expect(progress[0]).toEqual({ hashed: 0, total: 0 })
		expect(progress).toContainEqual(expect.objectContaining({ hashed: 1 }))
		expect(progress.at(-1)).toBeNull()
		const reported = progress.length
		const reposted: AllowListView = { record: recordOf(8n, 1_300n), nowSec: 1_400n }
		await expect(r.port.check(reposted, 22n)).resolves.toMatchObject({ state: "ACTIVE" })
		// In neither list, and the empty birth list builds no tree either.
		await expect(r.port.check(reposted, 33n)).resolves.toEqual({ state: "ABSENT" })
		expect([r.s.bot, r.w.loads(), r.w.made.length]).toEqual([["/v1/snapshots/7"], 1, 1])
		// Checks of a loaded list whose tree is built show nothing, so the page has no line to flash.
		expect(progress).toHaveLength(reported)
	})

	test("a load shows its trees' builds before the check answers, and a loaded list shows nothing more", async () => {
		const r = rig()
		const birthLeaves = [33n, 44n].map(aspLeaf).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
		const birthRoot = buildLeanImt(birthLeaves).root
		const record = { ...recordOf(7n), root: combineRoots(poolRoot, birthRoot), birthRoot, birthSize: 2n }
		r.s.snapshots.set(7n, serializeAspSnapshot({ sequence: 7n, poolRoot, birthRoot, poolLeaves, birthLeaves }))
		const view = { record, nowSec: 1_100n }
		const progress: unknown[] = []
		r.port.onProgress((p) => progress.push(p))
		await expect(r.port.check(view, 11n)).resolves.toMatchObject({ state: "ACTIVE" })
		expect(progress).toEqual([{ hashed: 0, total: 0 }, { hashed: 1, total: 1 }, { hashed: 1, total: 1 }, null])
		await expect(r.port.check(view, 44n)).resolves.toMatchObject({ state: "ACTIVE" })
		await expect(r.port.check(view, 33n)).resolves.toMatchObject({ state: "ACTIVE" })
		expect([progress.length, r.w.loads()]).toEqual([4, 1])
	})

	test("a load the worker takes minutes to verify is not cut: the check waits for it, then answers", async () => {
		const r = rig({ holdLoads: true })
		r.s.snapshots.set(7n, body(7n))
		const checked = r.port.check({ record: recordOf(7n), nowSec: 1_100n }, 11n)
		await vi.waitFor(() => expect(r.w.loads()).toBe(1))
		// Past every bound the page sets near a check: the download's idle and total limits, the quiet moment.
		r.timer.advance(600_000)
		await flush()
		r.w.made[0]?.releaseLoads()
		await expect(checked).resolves.toMatchObject({ state: "ACTIVE" })
	})

	test("a check of a loaded list that runs on shows, with its Cancel, after a quiet moment", async () => {
		const r = rig({ hold: true })
		r.s.snapshots.set(7n, body(7n))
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
		r.post(41, 1_500, recordOf(9n, 1_400n))
		r.s.snapshots.set(9n, body(9n))
		const view = { record: recordOf(7n), nowSec: 1_100n }
		await expect(r.port.check(view, 11n)).resolves.toMatchObject({ state: "ACTIVE" })
		expect(r.s.bot).toEqual(["/v1/snapshots/7", "/v1/snapshots/9"])
		r.s.snapshots.clear()
		r.port.cancel()
		r.port.checkAgain(view)
		await expect(r.port.check(view, 11n)).rejects.toMatchObject({ code: "LIST_UNAVAILABLE" })
		expect(r.s.bot.slice(2)).toEqual(["/v1/snapshots/7", "/v1/snapshots/9"])
	})

	test("a 404 after the record moved to other lists says the view is stale, holding nothing, so the caller reads again", async () => {
		const r = rig()
		// A post that retires drops the old body at once.
		const moved = [11n, 33n].map(aspLeaf)
		const movedRoot = buildLeanImt(moved).root
		r.post(41, 1_500, { ...recordOf(9n), poolRoot: movedRoot, root: combineRoots(movedRoot, 0n) })
		const view = { record: recordOf(7n), nowSec: 1_100n }
		await expect(r.port.check(view, 11n)).resolves.toEqual({ state: "STALE_ROOT" })
		expect(r.s.bot).toEqual(["/v1/snapshots/7"])
		// Not held as a failure: the same view checks again at once.
		r.s.snapshots.set(7n, body(7n))
		await expect(r.port.check(view, 11n)).resolves.toMatchObject({ state: "ACTIVE" })
	})

	test.each([
		["being reset", 9n, "LIST_RESETTING"],
		["never posted", 0n, "LIST_NOT_POSTED"],
	])("a record with no list, %s, fails every check at once with nothing fetched or held", async (_, sequence, code) => {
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
		for (const nowSec of [1_100n, 1_100n, 1_200n])
			await expect(r.port.check({ record: none, nowSec }, 11n)).rejects.toMatchObject({ code, retryInMs: 0 })
		expect([r.s.bot, r.s.rpc, r.w.made]).toEqual([[], [], []])
		r.s.snapshots.set(10n, body(10n))
		await expect(r.port.check({ record: recordOf(10n), nowSec: 1_100n }, 11n)).resolves.toMatchObject({ state: "ACTIVE" })
	})

	test("a 404 whose latest record is a clear reads as being reset, holding nothing", async () => {
		const r = rig()
		r.post(41, 1_500, {
			sequence: 8n,
			root: 0n,
			priorRoot: 0n,
			poolRoot: 0n,
			birthRoot: 0n,
			l1Block: 0n,
			rootTime: 0n,
			poolSize: 0n,
			birthSize: 0n,
		})
		const view = { record: recordOf(7n), nowSec: 1_100n }
		await expect(r.port.check(view, 11n)).rejects.toMatchObject({ code: "LIST_RESETTING", retryInMs: 0 })
		await expect(r.port.check(view, 11n)).rejects.toMatchObject({ code: "LIST_RESETTING" })
		expect([r.s.bot, r.w.made]).toEqual([["/v1/snapshots/7", "/v1/snapshots/7"], []])
	})

	test.each([
		["returns other lists", () => {}],
		["fails", (r: ReturnType<typeof rig>) => r.s.blocks.delete(hash(41))],
	])("a Cancel during the 404 fallback's record read is a held cancel when the read %s", async (_, then) => {
		const r = rig()
		r.post(41, 1_500, { ...recordOf(9n, 1_400n), root: combineRoots(poolRoot + 1n, 0n), poolRoot: poolRoot + 1n })
		r.s.afterBlockData = () => {
			then(r)
			r.port.cancel()
		}
		const view = { record: recordOf(7n), nowSec: 1_100n }
		await expect(r.port.check(view, 11n)).rejects.toMatchObject({ code: "LIST_CANCELLED" })
		await expect(r.port.check(view, 11n)).rejects.toMatchObject({ code: "LIST_CANCELLED", retryInMs: 0 })
		expect(r.s.bot).toEqual(["/v1/snapshots/7"])
	})

	test("a Cancel while the 404 fallback's record read is still pending answers at once", async () => {
		const r = rig()
		r.s.holdNode = true
		const view = { record: recordOf(7n), nowSec: 1_100n }
		const checking = handled(r.port.check(view, 11n))
		await vi.waitFor(() => expect(r.s.rpc).toHaveLength(1))
		r.port.cancel()
		await expect(checking).rejects.toMatchObject({ code: "LIST_CANCELLED" })
		expect(r.s.bot).toEqual(["/v1/snapshots/7"])
	})

	test("after a 404 fetches nothing more when the latest record keeps the roots but commits to another length", async () => {
		const r = rig()
		r.post(41, 1_500, { ...recordOf(9n, 1_400n), poolSize: 3n })
		const longer = JSON.parse(body(9n)) as { poolLeaves: string[] }
		r.s.snapshots.set(9n, JSON.stringify({ ...longer, poolLeaves: [...longer.poolLeaves, String(aspLeaf(33n))] }))
		const view = { record: recordOf(7n), nowSec: 1_100n }
		// Other lists, by length: the view is no longer the posted record's.
		await expect(r.port.check(view, 11n)).resolves.toEqual({ state: "STALE_ROOT" })
		expect(r.s.bot).toEqual(["/v1/snapshots/7"])
	})

	test("a list that does not match the chain is not fetched again until a Check again, which backs off", async () => {
		const r = rig()
		r.s.snapshots.set(7n, body(7n, poolRoot + 1n))
		const view = { record: recordOf(7n), nowSec: 1_100n }
		await expect(r.port.check(view, 11n)).rejects.toMatchObject({ code: "LIST_MISMATCH", retryInMs: 5_000 })
		await expect(r.port.check({ ...view, nowSec: 1_200n }, 11n)).rejects.toMatchObject({ code: "LIST_MISMATCH" })
		expect(r.s.bot).toHaveLength(1)
		expect(r.port.checkAgain(view)).toBe(false)
		r.timer.advance(4_999)
		expect(r.port.checkAgain(view)).toBe(false)
		r.timer.advance(1)
		expect(r.port.checkAgain(view)).toBe(true)
		await expect(r.port.check(view, 11n)).rejects.toMatchObject({ code: "LIST_MISMATCH", retryInMs: 10_000 })
		expect(r.s.bot).toHaveLength(2)
	})

	test("a list refused for its length holds only that record's lists: a record with the same roots and the list's length checks at once", async () => {
		const r = rig()
		r.s.snapshots.set(7n, body(7n))
		r.s.snapshots.set(8n, body(8n))
		const wrong = { record: { ...recordOf(7n), poolSize: 3n }, nowSec: 1_100n }
		await expect(r.port.check(wrong, 11n)).rejects.toMatchObject({ code: "LIST_MISMATCH" })
		const corrected = { record: recordOf(8n, 1_300n), nowSec: 1_400n }
		await expect(r.port.check(corrected, 11n)).resolves.toMatchObject({ state: "ACTIVE" })
		expect(r.s.bot).toEqual(["/v1/snapshots/7", "/v1/snapshots/8"])
	})

	test("a list that declares the record's roots but whose leaves build another never answers absent", async () => {
		const r = rig()
		const whole = JSON.parse(body(7n)) as { poolLeaves: string[] }
		r.s.snapshots.set(7n, JSON.stringify({ ...whole, poolLeaves: [whole.poolLeaves[0], String(aspLeaf(55n))] }))
		const view = { record: recordOf(7n), nowSec: 1_100n }
		await expect(r.port.check(view, 22n)).rejects.toMatchObject({ code: "LIST_MISMATCH" })
		r.timer.advance(5_000)
		expect(r.port.checkAgain(view)).toBe(true)
		await expect(r.port.check(view, 22n)).rejects.toMatchObject({ code: "LIST_MISMATCH" })
		expect(r.s.bot).toHaveLength(2)
	})

	test("Cancel ends the worker and the running check; the stopped list waits for a Check again", async () => {
		const r = rig({ hold: true })
		r.s.snapshots.set(7n, body(7n))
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
		expect(r.s.bot).toHaveLength(1)
		expect(r.port.checkAgain(view)).toBe(true)
		const again = r.port.check(view, 11n)
		await vi.waitFor(() => expect(r.w.made[1]?.requests.map((q) => q.kind)).toEqual(["load", "check"]))
		expect(r.s.bot).toHaveLength(2)
		r.w.made[0]?.release()
		r.w.made[0]?.crash()
		expect(await Promise.race([again.then(String, String), flush().then(() => "pending")])).toBe("pending")
	})

	test("a worker that dies fails its check as unavailable, frees the queue behind it, and the next check starts a new one", async () => {
		const r = rig({ hold: true })
		r.s.snapshots.set(7n, body(7n))
		const view = { record: recordOf(7n), nowSec: 1_100n }
		const progress: unknown[] = []
		r.port.onProgress((p) => progress.push(p))
		const held = handled(r.port.check(view, 11n))
		const queued = handled(r.port.check(view, 22n))
		await vi.waitFor(() => expect(progress[0]).toEqual({ hashed: 0, total: 0 }))
		await vi.waitFor(() => expect(r.w.made[0]?.requests.some((q) => q.kind === "check")).toBe(true))
		r.w.made[0]?.crash()
		await expect(held).rejects.toMatchObject({ code: "LIST_UNAVAILABLE" })
		expect(r.w.made[0]?.terminated).toBe(true)
		await vi.waitFor(() => expect(r.w.made).toHaveLength(2))
		r.w.made[1]?.crash()
		await expect(queued).rejects.toMatchObject({ code: "LIST_UNAVAILABLE" })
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
		const list = r.port.check({ record: recordOf(7n), nowSec: 1_500n }, 11n)
		const record = r.port.checkRecord({ text: served(), trust: TRUST, label: 2n })
		await vi.waitFor(() => expect(r.w.made[0]?.requests.map((q) => q.kind)).toEqual(["load", "check"]))
		expect(r.s.rpc).toEqual([])
		r.port.cancel()
		await expect(list).rejects.toMatchObject({ code: "LIST_CANCELLED" })
		await expect(record).rejects.toMatchObject({ code: "LIST_CANCELLED" })
		expect([r.s.rpc, r.w.made.flatMap((w) => w.requests).some((q) => q.kind === "record")]).toEqual([[], false])
	})

	test("a worker that dies between checks has the list loaded into the next one", async () => {
		const r = rig()
		r.s.snapshots.set(7n, body(7n))
		const view = { record: recordOf(7n), nowSec: 1_100n }
		await expect(r.port.check(view, 11n)).resolves.toMatchObject({ state: "ACTIVE" })
		r.w.made[0]?.crash()
		await expect(r.port.check(view, 22n)).resolves.toMatchObject({ state: "ACTIVE" })
		expect(r.w.made[1]?.requests.map((q) => q.kind)).toEqual(["load", "check"])
	})

	test("Cancel also ends a download still under way, and the stop does not lengthen the list's next backoff", async () => {
		const r = rig()
		r.s.holdBot = true
		const view = { record: recordOf(7n), nowSec: 1_100n }
		const downloading = handled(r.port.check(view, 11n))
		await vi.waitFor(() => expect(r.s.bot).toHaveLength(1))
		r.port.cancel()
		await expect(downloading).rejects.toMatchObject({ code: "LIST_CANCELLED" })
		expect(r.w.made).toEqual([])
		r.s.holdBot = false
		r.s.snapshots.set(7n, body(7n, poolRoot + 1n))
		expect(r.port.checkAgain(view)).toBe(true)
		await expect(r.port.check(view, 11n)).rejects.toMatchObject({ code: "LIST_MISMATCH", retryInMs: 5_000 })
	})

	test("a worker that answers a check without a result, or cannot start, fails the check as unavailable", async () => {
		const r = rig()
		r.s.snapshots.set(7n, body(7n))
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
		for (const worker of [loose, broken]) {
			const port = stackAllowList({ nodeUrl: NODE, registry: REGISTRY, botUrl: BOT, timer: r.timer, worker, fetch: r.fetchFn })
			await expect(port.check({ record: recordOf(7n), nowSec: 1_100n }, 11n)).rejects.toMatchObject({ code: "LIST_UNAVAILABLE" })
		}
	})
})
