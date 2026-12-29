/**
 * The allow list for a stack build: the registry's record and its time read at one Aztec block, and each label
 * checked in the page's one allow-list worker against the bot's snapshot of the lists loaded there. Only `load`, which
 * the page runs in the background at its own pace, asks the bot for anything: a check, a send's included, reads the
 * lists loaded, so no request to the bot follows what the user does. Work is keyed by the lists, both roots and both
 * lengths, never the sequence: a re-post of the same lists under a new sequence costs no download and no tree build.
 * A list that failed is loaded again by a later load once its backoff has passed, one whose load was stopped only after
 * a Check again. A record with no list checks nothing and fetches nothing. A backoff runs from the download, never from
 * when the worker found the snapshot bad, so a bot that serves lists not matching the record can see only that a check
 * ran longer than the wait.
 */
import { type Hex, provesAgainst, readRootRecord } from "@pp/label-paths"
import { z } from "zod"
import { type AllowListCode, AllowListError, HELD_LIST_CODES } from "../errors"
import { noListCode } from "../list-post"
import type { AllowListPort, AllowListProgress, AllowListView, ListLoad, LoadedLists, RecordCheck, RecordResult, Timer } from "../ports"
import type { LabelCheck } from "../stack-types"
import { type DownloadLimits, downloadSnapshot } from "./snapshot-download"
import { type JobReply, type JobRequest, type ListFailure, listsKey } from "./snapshot-protocol"

/** A failed list's first load again waits this long from its download, each later one twice the last, up to the cap. */
const BACKOFF_MS = 5_000
/** As `BACKOFF_MS`, for a snapshot that is not the record's lists: asked for by its sequence, it does not pass by itself. */
const BAD_SNAPSHOT_BACKOFF_MS = 60_000
const MAX_BACKOFF_MS = 300_000
const NODE_TIMEOUT_MS = 10_000
/** How long a check with nothing to download may run before it shows: past a frame, short of a wait anyone notices. */
const QUIET_CHECK_MS = 250

export interface JobWorker {
	post(req: JobRequest): void
	onReply(f: (reply: JobReply) => void): void
	/** The worker failed to load, crashed, or sent a message that could not be read. */
	onError(f: () => void): void
	terminate(): void
}

export interface AllowListDeps {
	nodeUrl: string
	/** The registry's `AztecAddress.toString()`. */
	registry: Hex
	botUrl: string
	timer: Timer
	/** A fresh worker; the page starts one at the first load and again only after a Cancel or a crash. */
	worker(): JobWorker
	fetch?: typeof fetch
	limits?: DownloadLimits
}

/** The page's worker over the browser's `Worker`. */
export function browserWorker(): JobWorker {
	const w = new Worker(new URL("./allow-list.worker.ts", import.meta.url), { type: "module" })
	return {
		post: (req) => w.postMessage(req),
		onReply: (f) => w.addEventListener("message", (e: MessageEvent<JobReply>) => f(e.data)),
		onError(f) {
			w.addEventListener("error", () => f())
			w.addEventListener("messageerror", () => f())
		},
		terminate: () => w.terminate(),
	}
}

const quantity = z.union([
	z.string().regex(/^(0|[1-9][0-9]*|0x[0-9a-fA-F]+)$/),
	z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
])
const blockData = z.object({
	result: z.object({
		blockHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
		header: z.object({ globalVariables: z.object({ timestamp: quantity }) }),
	}),
})

/** The latest block's hash and timestamp, from one answer. */
async function latestBlock(nodeUrl: string, fetchFn: typeof fetch, signal?: AbortSignal): Promise<{ hash: Hex; timestamp: bigint }> {
	const res = await fetchFn(nodeUrl, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "node_getBlockData", params: ["latest"] }),
		cache: "no-store",
		redirect: "error",
		signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(NODE_TIMEOUT_MS)]) : AbortSignal.timeout(NODE_TIMEOUT_MS),
	})
	if (!res.ok) throw new Error(`node_getBlockData: HTTP ${res.status}`)
	const parsed = blockData.safeParse(await res.json())
	if (!parsed.success) throw new Error("node_getBlockData: unexpected answer")
	const { blockHash, header } = parsed.data.result
	return { hash: blockHash as Hex, timestamp: BigInt(header.globalVariables.timestamp) }
}

/** `p`, or a cancel as soon as `signal` aborts: a read given `signal` rejects with its reason, not `LIST_CANCELLED`. */
function unlessCancelled<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const stop = () => reject(new AllowListError("LIST_CANCELLED"))
		if (signal.aborted) return stop()
		signal.addEventListener("abort", stop, { once: true })
		p.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop))
	})
}

const FROM_WORKER: Record<ListFailure, AllowListCode> = {
	MISMATCH: "LIST_MISMATCH",
	OVERSIZED: "LIST_OVERSIZED",
	NOT_LOADED: "LIST_UNAVAILABLE",
}

const BAD_SNAPSHOT: ReadonlySet<AllowListCode> = new Set(["LIST_MISMATCH", "LIST_OVERSIZED"])

const backoff = (code: AllowListCode, attempts: number) =>
	Math.min((BAD_SNAPSHOT.has(code) ? BAD_SNAPSHOT_BACKOFF_MS : BACKOFF_MS) * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS)

const codeIn = (err: unknown): AllowListCode => (err instanceof AllowListError ? err.code : "LIST_UNAVAILABLE")

type Held = { code: AllowListCode; at: number }

/** A snapshot downloaded at `at`, or kept, for `view`'s lists, `key`, on its way into the worker. */
type Fetched = { view: AllowListView; key: string; text: string; at: number }

/**
 * What the worker holds and how it got there: the lists' key and the record a load loaded them for, the one snapshot
 * text kept to load a new worker after a Cancel or a crash without asking the bot again, and how many loads have ended.
 * Plain memory only, never a Blob or storage, which a browser may write to disk. The text is at most the download's
 * bound, `MAX_SNAPSHOT_BYTES` (41,944,064 bytes, 40 MiB, with both lists full), and is replaced by the next snapshot
 * loaded or stopped on its way in. Meanwhile the page can also hold the snapshot in the worker's step, the newest one
 * downloaded and the download under way, each within that bound, and the worker its own copy and its trees.
 */
class Holding {
	key: string | null = null
	view: AllowListView | null = null
	loads = 0
	private text: Omit<Fetched, "view"> | null = null
	private last: AllowListCode | null = null
	private readonly waiting = new Set<(outcome: AllowListCode | null) => void>()

	took(f: Fetched): void {
		this.key = f.key
		this.view = f.view
		this.keep(f)
	}

	/** Keeps `f`'s text alone: a snapshot stopped on its way into the worker. */
	keep({ key, text, at }: Fetched): void {
		this.text = { key, text, at }
	}

	/** The worker is gone, and its lists with it; the text stays. */
	lost(): void {
		this.key = null
		this.view = null
	}

	/** Drops it all, and ends each wait for a load as cancelled, counting none. */
	forget(): void {
		this.lost()
		this.text = null
		for (const f of [...this.waiting]) f("LIST_CANCELLED")
		this.waiting.clear()
	}

	kept(key: string): Omit<Fetched, "view" | "key"> | null {
		return this.text?.key === key ? { text: this.text.text, at: this.text.at } : null
	}

	/** The lists loaded with their text, to load again. */
	held(): Fetched | null {
		const { key, view, text } = this
		return key !== null && view !== null && text?.key === key ? { ...text, view } : null
	}

	ended(outcome: AllowListCode | null): void {
		this.loads++
		this.last = outcome
		for (const f of [...this.waiting]) f(outcome)
		this.waiting.clear()
	}

	/** How the first load to end once `after` loads have ended ends: at once if one already has. */
	next(after: number, signal?: AbortSignal): Promise<AllowListCode | null> {
		return new Promise((resolve, reject) => {
			if (signal?.aborted) return reject(new AllowListError("LIST_CANCELLED"))
			if (this.loads > after) return resolve(this.last)
			const stop = () => {
				this.waiting.delete(ended)
				reject(new AllowListError("LIST_CANCELLED"))
			}
			const ended = (outcome: AllowListCode | null) => {
				signal?.removeEventListener("abort", stop)
				resolve(outcome)
			}
			this.waiting.add(ended)
			signal?.addEventListener("abort", stop, { once: true })
		})
	}
}

class StackAllowList implements AllowListPort {
	private readonly fetchFn: typeof fetch
	private readonly listeners = new Set<(p: AllowListProgress | null) => void>()
	/**
	 * Failures by lists key: a held one (`HELD_LIST_CODES`) until a load gets past its backoff or a Check again clears a
	 * stop, an unavailable one until a load answers; `attempts` outlives them, so the backoff grows.
	 */
	private readonly failures = new Map<string, Held>()
	private readonly attempts = new Map<string, number>()
	private worker: JobWorker | null = null
	private readonly holding = new Holding()
	/**
	 * The newest snapshot for the worker, so a load meanwhile does not fetch it again; the queued turn takes it when it
	 * starts, so one replaced before then never loads, and `intake` is that turn until it starts.
	 */
	private pending: Fetched | null = null
	private intake: Promise<AllowListCode | null> | null = null
	/** The load whose reads and download run, and their abort, which Cancel and `forget` reach. */
	private fetching: Promise<ListLoad> | null = null
	private reads: AbortController | null = null
	/** The lists of the record the last load read, `null` for none: lists taken later end every other failure. */
	private latest: string | null = null
	/** Bumped by `forget`, so work it ended holds nothing afterwards. */
	private era = 0
	/** Whether a load's download runs, so a check that ends meanwhile leaves its progress shown. */
	private downloading = false
	/** The running check's abort, and where the worker's next answer goes. */
	private active: AbortController | null = null
	private answer: ((reply: JobReply) => void) | null = null
	/** Whether the listeners hold progress, so a check that downloaded and hashed nothing ends without a clear. */
	private showing = false
	/** Bumped by Cancel, so a check queued before it never starts. */
	private generation = 0
	private queue: Promise<unknown> = Promise.resolve()

	constructor(private readonly d: AllowListDeps) {
		// Called as a method, the browser's `fetch` throws unless its receiver is the global.
		this.fetchFn = d.fetch ?? ((input, init) => fetch(input, init))
	}

	current(): Promise<AllowListView> {
		return this.viewAt()
	}

	/** The record and its time, both read at one block; `signal` ends both reads, so a stopped one asks nothing more. */
	private async viewAt(signal?: AbortSignal): Promise<AllowListView> {
		const block = await latestBlock(this.d.nodeUrl, this.fetchFn, signal)
		signal?.throwIfAborted()
		const at = { aztecNode: this.d.nodeUrl, registry: this.d.registry, at: block.hash }
		const record = await readRootRecord(signal ? { ...at, signal } : at)
		return { record, nowSec: block.timestamp }
	}

	/**
	 * Its reads and download run outside the queue and are all it settles on, so no check delays or brings forward what
	 * the bot sees, or the poll after; only the worker's step waits its turn there, and ends `ended`.
	 */
	load(): Promise<ListLoad> {
		if (this.fetching) return this.fetching
		const era = this.era
		const before = this.holding.view
		const end = (outcome: AllowListCode | null) => {
			if (era !== this.era) return false
			this.holding.ended(outcome)
			return outcome !== null || this.holding.view !== before
		}
		const mine = this.fetchNow(era).then(
			(f) => ({ ended: (f === null || typeof f === "string" ? Promise.resolve(f) : this.enqueue(f, era)).then(end) }),
			(err: unknown) => ({ ended: Promise.resolve(end(codeIn(err))) }),
		)
		this.fetching = mine
		void mine.finally(() => {
			if (this.fetching === mine) this.fetching = null
			this.settleProgress()
		})
		return mine
	}

	loaded(): Promise<LoadedLists> {
		return Promise.resolve({ view: this.holding.view, loads: this.holding.loads })
	}

	nextLoad(after: number, signal?: AbortSignal): Promise<AllowListCode | null> {
		return this.holding.next(after, signal)
	}

	/**
	 * A load's reads: the record now and, unless its lists are loaded, on their way in, or held as failed or stopped,
	 * their snapshot, kept or downloaded. Answers the failure held, or `null` when there is nothing to load.
	 */
	private async fetchNow(era: number): Promise<Fetched | AllowListCode | null> {
		const reads = new AbortController()
		this.reads = reads
		try {
			const view = await unlessCancelled(this.viewAt(reads.signal), reads.signal).catch((err: unknown) => {
				throw err instanceof AllowListError ? err : new AllowListError("LIST_UNAVAILABLE")
			})
			const key = noListCode(view.record) ? null : listsKey(view.record)
			if (era === this.era) this.latest = key
			if (key === null || key === this.holding.key || key === this.pending?.key) return null
			const held = this.failures.get(key)
			if (held && (held.code === "LIST_CANCELLED" || this.waitLeft(key, held) > 0)) return held.code
			const kept = this.holding.kept(key)
			if (kept) return { view, key, ...kept }
			const text = await this.download(view, key, reads.signal, era)
			return text === null ? null : { view, key, text, at: this.d.timer.now() }
		} finally {
			if (this.reads === reads) this.reads = null
		}
	}

	/** The snapshot of `view`'s lists from the bot, shown with its Cancel from the start; `null` as `snapshotText`. */
	private async download(view: AllowListView, key: string, signal: AbortSignal, era: number): Promise<string | null> {
		this.downloading = true
		this.progress({ hashed: 0, total: 0 })
		try {
			return await this.snapshotText(view, key, signal)
		} catch (err) {
			throw this.failed(key, codeIn(err), era)
		} finally {
			this.downloading = false
		}
	}

	/** `f` as the snapshot the queued turn takes, queuing one unless one waits already; how that turn ends. */
	private enqueue(f: Fetched, era: number): Promise<AllowListCode | null> {
		if (era !== this.era) return Promise.resolve(null)
		this.pending = f
		// Rejected only by a Cancel before the turn starts, which keeps `pending`'s text.
		this.intake ??= this.queued(() => this.take(era)).catch(() => null)
		return this.intake
	}

	/**
	 * The newest snapshot into the worker, verified against its record's roots and lengths as any load is. The worker
	 * drops what it held to take it, so lists that fail leave the ones loaded before loaded again, from their text,
	 * while that record still proves against them and no newer snapshot waits. A failure is timed from the download.
	 */
	private async take(era: number): Promise<AllowListCode | null> {
		this.intake = null
		const f = this.pending
		if (f === null || era !== this.era) return null
		const into = (g: Fetched, signal: AbortSignal) =>
			this.ask({ kind: "load", key: g.key, text: g.text, lists: g.view.record }, signal).then(() => this.holding.took(g))
		try {
			await this.asActive(async (signal) => {
				const before = this.holding.held()
				this.holding.lost()
				await into(f, signal).catch(async (err: unknown) => {
					const newest = this.pending === f && era === this.era
					if (signal.aborted && newest) this.holding.keep(f)
					else if (before && newest && provesAgainst(f.view.record, before.view.record.root)) {
						await into(before, signal).catch(() => {})
					}
					throw err
				})
			})
			// Lists taken end every failure but the newest record's, whose retry times stay its own.
			for (const key of [...this.failures.keys()]) if (key === f.key || key !== this.latest) this.failures.delete(key)
			return null
		} catch (err) {
			return this.failed(f.key, codeIn(err), era, f.at).code
		} finally {
			if (this.pending === f) this.pending = null
			this.settleProgress()
		}
	}

	check(view: AllowListView, label: bigint): Promise<LabelCheck> {
		const none = noListCode(view.record)
		if (none) return Promise.reject(new AllowListError(none))
		return this.queued(() => this.run(view, label))
	}

	checkRecord(c: Omit<RecordCheck, "tipSec">): Promise<{ view: AllowListView; result: RecordResult }> {
		return this.queued(() =>
			this.asActive(async (signal) => {
				try {
					// Read once the checks queued before it are done, so a long one ahead does not age the time it is judged at.
					const view = await unlessCancelled(this.viewAt(signal), signal)
					const reply = await this.ask({ kind: "record", check: { ...c, tipSec: view.nowSec } }, signal)
					if (reply.kind !== "recordChecked") throw new AllowListError("LIST_UNAVAILABLE")
					return { view, result: reply.result }
				} catch (err) {
					throw err instanceof AllowListError ? err : new AllowListError("LIST_UNAVAILABLE")
				}
			}),
		)
	}

	/** `job` after every check queued before it, unless a Cancel came first. */
	private queued<T>(job: () => Promise<T>): Promise<T> {
		const mine = this.generation
		const next = this.queue.then(() => {
			if (mine !== this.generation) throw new AllowListError("LIST_CANCELLED")
			return job()
		})
		this.queue = next.catch(() => {})
		return next
	}

	/**
	 * `body` as the running check, which Cancel aborts: one that answers within a frame shows nothing, one that runs on
	 * shows, with its Cancel, until it ends.
	 */
	private async asActive<T>(body: (signal: AbortSignal) => Promise<T>): Promise<T> {
		const abort = new AbortController()
		this.active = abort
		const answered = new AbortController()
		void this.d.timer.sleep(QUIET_CHECK_MS, answered.signal).then((late) => {
			if (late && this.active === abort && !this.showing) this.progress({ hashed: 0, total: 0 })
		})
		try {
			return await body(abort.signal)
		} finally {
			answered.abort()
			this.active = null
			this.answer = null
			this.settleProgress()
		}
	}

	onProgress(f: (p: AllowListProgress | null) => void): () => void {
		this.listeners.add(f)
		return () => void this.listeners.delete(f)
	}

	cancel(): void {
		this.generation++
		// A snapshot that only waits its turn is not what a Cancel stops: it stays kept, for the next load to take.
		if (this.intake && this.pending) this.holding.keep(this.pending)
		if (this.intake) this.pending = null
		this.intake = null
		this.worker?.terminate()
		this.worker = null
		this.holding.lost()
		this.active?.abort()
		this.reads?.abort()
	}

	checkAgain(view: AllowListView): boolean {
		const key = listsKey(view.record)
		if (this.failures.get(key)?.code !== "LIST_CANCELLED") return false
		this.failures.delete(key)
		return true
	}

	forget(): void {
		this.era++
		this.cancel()
		this.fetching = null
		this.failures.clear()
		this.attempts.clear()
		this.holding.forget()
		this.pending = null
		this.latest = null
	}

	/** Clears the progress shown once no check, download or snapshot on its way into the worker is left to show. */
	private settleProgress(): void {
		if (!this.active && !this.downloading && !this.pending) this.progress(null)
	}

	private progress(p: AllowListProgress | null): void {
		if (p === null && !this.showing) return
		this.showing = p !== null
		for (const f of [...this.listeners]) f(p)
	}

	private live(): JobWorker {
		if (this.worker) return this.worker
		const w = this.d.worker()
		w.onReply((reply) => {
			if (w !== this.worker) return
			if (reply.kind === "progress") this.progress({ hashed: reply.hashed, total: reply.total })
			else this.answer?.(reply)
		})
		// A dead worker never answers: the waiting check fails as unavailable, and the next load starts a new one.
		w.onError(() => {
			if (w !== this.worker) return
			w.terminate()
			this.worker = null
			this.holding.lost()
			this.answer?.({ kind: "failed", failure: "NOT_LOADED" })
		})
		this.worker = w
		return w
	}

	/** The worker's answer to `req`; a failure it reports also drops the list it held. */
	private async ask(req: JobRequest, signal: AbortSignal): Promise<Exclude<JobReply, { kind: "failed" | "progress" }>> {
		const reply = await new Promise<JobReply>((resolve, reject) => {
			if (signal.aborted) return reject(new AllowListError("LIST_CANCELLED"))
			this.answer = resolve
			signal.addEventListener("abort", () => reject(new AllowListError("LIST_CANCELLED")), { once: true })
			this.live().post(req)
		})
		// A Cancel or `forget` since the answer took its worker: nothing it answered is held.
		if (signal.aborted) throw new AllowListError("LIST_CANCELLED")
		if (reply.kind === "progress") throw new AllowListError("LIST_UNAVAILABLE")
		if (reply.kind !== "failed") return reply
		this.holding.lost()
		throw new AllowListError(FROM_WORKER[reply.failure])
	}

	/** How long a load of `key`'s list must still wait: only a held failure but a stop backs off. */
	private waitLeft(key: string, held: Held): number {
		const backsOff = HELD_LIST_CODES.has(held.code) && held.code !== "LIST_CANCELLED"
		return Math.max(0, held.at + (backsOff ? backoff(held.code, this.attempts.get(key) ?? 0) : 0) - this.d.timer.now())
	}

	/** `code` for `key`'s lists at `at`, kept as `failures` says unless `forget` came since `era`. */
	private failed(key: string, code: AllowListCode, era: number, at = this.d.timer.now()): AllowListError {
		if (era !== this.era || !(HELD_LIST_CODES.has(code) || code === "LIST_UNAVAILABLE")) return new AllowListError(code)
		if (HELD_LIST_CODES.has(code) && code !== "LIST_CANCELLED") this.attempts.set(key, (this.attempts.get(key) ?? 0) + 1)
		const held = { code, at }
		this.failures.set(key, held)
		return new AllowListError(code, this.waitLeft(key, held))
	}

	/**
	 * The snapshot of `view`'s lists, from the record's own sequence; after a 404, once more from the latest record's.
	 * `null` when that record holds other lists: the record moved since `view` was read, as a post that retires drops
	 * the old body at once.
	 */
	private async snapshotText(view: AllowListView, key: string, signal: AbortSignal): Promise<string | null> {
		const url = (sequence: bigint) => `${this.d.botUrl}/v1/snapshots/${sequence}`
		const deps = { fetch: this.fetchFn, timer: this.d.timer, signal, ...(this.d.limits ? { limits: this.d.limits } : {}) }
		const text = await downloadSnapshot(url(view.record.sequence), deps)
		if (text !== null) return text
		// After a restart the bot serves only what it holds; a re-post keeps the lists. A clear answers 404 too,
		// until the next post.
		const read = readRootRecord({ aztecNode: this.d.nodeUrl, registry: this.d.registry, signal }).catch(() => null)
		const latest = await unlessCancelled(read, signal)
		const none = latest && noListCode(latest)
		if (none) throw new AllowListError(none)
		if (latest === null) throw new AllowListError("LIST_UNAVAILABLE")
		if (listsKey(latest) !== key) return null
		const again = await downloadSnapshot(url(latest.sequence), deps)
		if (again === null) throw new AllowListError("LIST_UNAVAILABLE")
		return again
	}

	/**
	 * `label` under `view` from the lists loaded, while their root is `view`'s or its prior. An absence from lists that
	 * are not `view`'s own says nothing: a post that added may have admitted the label.
	 */
	private async run(view: AllowListView, label: bigint): Promise<LabelCheck> {
		const loaded = this.holding.view
		const key = listsKey(view.record)
		if (loaded && provesAgainst(view.record, loaded.record.root)) {
			const result = await this.checkLoaded(loaded, label)
			if (result.state !== "ABSENT" || listsKey(loaded.record) === key) return result
		}
		const held = this.failures.get(key)
		if (held) throw new AllowListError(held.code, this.waitLeft(key, held))
		throw new AllowListError("LIST_LOADING")
	}

	private checkLoaded(loaded: AllowListView, label: bigint): Promise<LabelCheck> {
		const key = listsKey(loaded.record)
		const era = this.era
		return this.asActive(async (signal) => {
			try {
				const reply = await this.ask({ kind: "check", key, record: loaded.record, label }, signal)
				if (reply.kind !== "checked") throw new AllowListError("LIST_UNAVAILABLE")
				return reply.result
			} catch (err) {
				throw this.failed(key, codeIn(err), era)
			}
		})
	}
}

export const stackAllowList = (d: AllowListDeps): AllowListPort => new StackAllowList(d)
