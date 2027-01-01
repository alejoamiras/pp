/**
 * The allow list for a stack build: the registry's record and its time read at one Aztec block, and each label
 * checked in the page's one allow-list worker against the bot's snapshot of the lists loaded there. Only `load`, which
 * the page runs in the background at its own pace, asks the bot for anything: a check, a send's included, reads the
 * lists loaded, so no request to the bot follows what the user does. Work is keyed by the list, its root and its
 * length, never the sequence: a re-post of the same list under a new sequence costs no download and no tree build.
 * A list that failed is loaded again by a later load once its backoff has passed, one whose load was stopped only after
 * a Check again. A record with no list checks nothing and fetches nothing. A registry of a class whose storage
 * label-paths does not describe is refused before any slot is read, and from then on with no request.
 *
 * Invariant: what the page asks the bot for, and when, depends only on the records it read, the snapshots it fetched,
 * the clock and the user's own Cancel and Check again; never on what the worker holds, has finished or refused. So a
 * load compares the record with the newest fetch, never with the lists loaded, and a failure is held on the fetch it
 * belongs to and counts only while that fetch is the newest: the refusal of a snapshot a newer fetch replaced, or a
 * check's failure on lists it replaced, is its caller's alone. A refusal's wait runs from its download. The one
 * exception: a bot that serves lists not matching the record can see that a check held the worker past their wait.
 */
import { type Hex, provesAgainst, RegistryClassError, readRootRecord } from "@pp/label-paths"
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
/** The failures a fetch holds: the rest end with the call that met them. */
const HOLDS: ReadonlySet<AllowListCode> = new Set([...HELD_LIST_CODES, "LIST_UNAVAILABLE"])

const backoff = (code: AllowListCode, attempts: number) =>
	Math.min((BAD_SNAPSHOT.has(code) ? BAD_SNAPSHOT_BACKOFF_MS : BACKOFF_MS) * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS)

const codeIn = (err: unknown): AllowListCode => (err instanceof AllowListError ? err.code : "LIST_UNAVAILABLE")

type Held = { code: AllowListCode; at: number }

/** The snapshot fetch `id` downloaded at `at` for `view`'s lists, `key`, on its way into the worker. */
type Fetched = { id: number; view: AllowListView; key: string; text: string; at: number }

/**
 * One fetch of a record's lists: its snapshot, `null` once its download failed or the worker refused it as not the
 * record's lists; the failure held on it; and the failures in a row its lists have met, which their next wait doubles.
 */
type Fetch = Omit<Fetched, "text"> & { text: string | null; failure: Held | null; attempts: number }

/**
 * What the worker holds and how it got there: the lists' key, the record a load loaded them for and their text, to
 * load them again when a newer snapshot fails; and how many loads have ended.
 */
class Holding {
	id: number | null = null
	key: string | null = null
	view: AllowListView | null = null
	loads = 0
	private text: Omit<Fetched, "view"> | null = null
	private last: AllowListCode | null = null
	private readonly waiting = new Set<(outcome: AllowListCode | null) => void>()

	took({ id, key, view, text, at }: Fetched): void {
		this.id = id
		this.key = key
		this.view = view
		this.text = { id, key, text, at }
	}

	/** The worker is gone, and its lists with it. */
	lost(): void {
		this.id = null
		this.key = null
		this.view = null
		this.text = null
	}

	/** Drops it all, and ends each wait for a load as cancelled, counting none. */
	forget(): void {
		this.lost()
		for (const f of [...this.waiting]) f("LIST_CANCELLED")
		this.waiting.clear()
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
	private worker: JobWorker | null = null
	private readonly holding = new Holding()
	/**
	 * The newest fetch: what a load compares the record with; the failure held for its lists, a held one
	 * (`HELD_LIST_CODES`) until its wait passes or a Check again clears a stop, an unavailable one until a load answers;
	 * and its text, loaded again with no request once the worker lost those lists to a Cancel or a crash. The text is
	 * plain memory only, never a Blob or storage, which a browser may write to disk, and at most the download's bound,
	 * `MAX_SNAPSHOT_BYTES` (20,972,544 bytes, 20 MiB, with the list full). Beside it the page holds the loaded lists'
	 * text while a newer one waits for the worker, and the download under way, each within that bound, and the worker
	 * its own copy and trees.
	 */
	private newest: Fetch | null = null
	private fetches = 0
	/** `newest`, for the queued turn to take when it starts, and `waitingTurn` that turn until it starts. */
	private pending: Fetched | null = null
	private waitingTurn: Promise<AllowListCode | null> | null = null
	/** The load whose reads and download run, and their abort, which Cancel and `forget` reach. */
	private fetching: Promise<ListLoad> | null = null
	private reads: AbortController | null = null
	/** Bumped by `forget`, so work it ended holds nothing afterwards. */
	private era = 0
	/**
	 * Set once the registry address holds a contract of another class: its class cannot change into the one the page
	 * reads, so no read asks again. An address with no contract is refused at each read, since a node still syncing
	 * shows none yet.
	 */
	private wrongClass = false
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

	/**
	 * The record and its time, both read at one block; `signal` ends both reads, so a stopped one asks nothing more.
	 * @throws AllowListError `LIST_WRONG_REGISTRY` for a registry `readRootRecord` refuses by its class;
	 *   `LIST_UNAVAILABLE` for an address that holds no contract at that block, which the next read asks again
	 */
	private async viewAt(signal?: AbortSignal): Promise<AllowListView> {
		if (this.wrongClass) throw new AllowListError("LIST_WRONG_REGISTRY")
		const block = await latestBlock(this.d.nodeUrl, this.fetchFn, signal)
		signal?.throwIfAborted()
		const at = { aztecNode: this.d.nodeUrl, registry: this.d.registry, at: block.hash }
		const record = await readRootRecord(signal ? { ...at, signal } : at).catch((err: unknown) => {
			if (!(err instanceof RegistryClassError)) throw err
			// No contract yet, as at a node behind the registry's deployment, can change; a class cannot.
			if (err.found === null) throw new AllowListError("LIST_UNAVAILABLE")
			this.wrongClass = true
			throw new AllowListError("LIST_WRONG_REGISTRY")
		})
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
	 * A load's reads: the record now and, unless the newest fetch is its lists, their snapshot downloaded; when it is,
	 * the failure it holds, its text again if the worker lost it, or a download once its text is gone and its wait has
	 * passed. Answers the failure held, or `null` when there is nothing to load.
	 */
	private async fetchNow(era: number): Promise<Fetched | AllowListCode | null> {
		const reads = new AbortController()
		this.reads = reads
		try {
			const view = await unlessCancelled(this.viewAt(reads.signal), reads.signal).catch((err: unknown) => {
				throw err instanceof AllowListError ? err : new AllowListError("LIST_UNAVAILABLE")
			})
			if (noListCode(view.record)) return null
			const key = listsKey(view.record)
			const last = this.newest?.key === key ? this.newest : null
			const held = last?.failure
			if (last && held && (held.code === "LIST_CANCELLED" || this.waitLeft(last) > 0)) return held.code
			if (last?.text != null) {
				// Fetched already: nothing to ask; into the worker again, from its text, if the worker lost it.
				if (key === this.holding.key || key === this.pending?.key) return null
				return { id: last.id, view, key, text: last.text, at: last.at }
			}
			const text = await this.download(view, key, reads.signal, era, last)
			const at = this.d.timer.now()
			if (text === null || era !== this.era) return null
			const f = { id: ++this.fetches, view, key, text, at }
			this.newest = { ...f, failure: null, attempts: last?.attempts ?? 0 }
			return f
		} finally {
			if (this.reads === reads) this.reads = null
		}
	}

	/**
	 * The snapshot of `view`'s lists from the bot, shown with its Cancel from the start; `null` as `snapshotText`. One that
	 * fails is the newest fetch from then on, holding its failure, its lists' run of failures carried on from `last`.
	 */
	private async download(view: AllowListView, key: string, signal: AbortSignal, era: number, last: Fetch | null) {
		this.downloading = true
		this.progress({ hashed: 0, total: 0 })
		try {
			return await this.snapshotText(view, key, signal)
		} catch (err) {
			const code = codeIn(err)
			if (era !== this.era || !HOLDS.has(code)) throw new AllowListError(code)
			const at = this.d.timer.now()
			const f: Fetch = { id: ++this.fetches, view, key, text: null, at, failure: null, attempts: last?.attempts ?? 0 }
			this.newest = f
			throw this.hold(f, code, at)
		} finally {
			this.downloading = false
		}
	}

	/** `f` as the snapshot the queued turn takes, queuing one unless one waits already; how that turn ends. */
	private enqueue(f: Fetched, era: number): Promise<AllowListCode | null> {
		if (era !== this.era) return Promise.resolve(null)
		this.pending = f
		// Rejected only by a Cancel before the turn starts, which keeps `pending`'s text.
		this.waitingTurn ??= this.queued(() => this.take(era)).catch(() => null)
		return this.waitingTurn
	}

	/**
	 * The newest snapshot into the worker, verified against its record's roots and lengths as any load is. The worker
	 * drops what it held to take it, so lists that fail leave the ones loaded before loaded again, from their text,
	 * while that record still proves against them and no newer snapshot waits. A failure is timed from the download and
	 * held only while its fetch is the newest; a refusal also drops the text, so the next load asks the bot again, while
	 * a stop or a crash keeps it.
	 */
	private async take(era: number): Promise<AllowListCode | null> {
		this.waitingTurn = null
		const f = this.pending
		if (f === null || era !== this.era) return null
		const into = (g: Fetched, signal: AbortSignal) =>
			this.ask({ kind: "load", key: g.key, text: g.text, lists: g.view.record }, signal).then(() => {
				// In the same step that takes the lists: a Cancel or `forget` may land in any turn since the answer.
				if (signal.aborted) throw new AllowListError("LIST_CANCELLED")
				this.holding.took(g)
			})
		try {
			await this.asActive(async (signal) => {
				const before = this.holding.held()
				this.holding.lost()
				await into(f, signal).catch(async (err: unknown) => {
					const newest = this.pending === f && era === this.era
					if (!signal.aborted && before && newest && provesAgainst(f.view.record, before.view.record.root)) {
						await into(before, signal).catch(() => {})
					}
					throw err
				})
			})
			if (this.newest?.id === f.id) this.newest.failure = null
			return null
		} catch (err) {
			const code = codeIn(err)
			const newest = this.newest
			// A fetch a newer one replaced, or one `forget` ended: its outcome is its caller's alone.
			if (era !== this.era || newest?.id !== f.id) return code
			if (BAD_SNAPSHOT.has(code)) newest.text = null
			return this.hold(newest, code, f.at).code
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
		// A snapshot that only waits its turn is not what a Cancel stops: it stays the newest, for the next load to take.
		if (this.waitingTurn) this.pending = null
		this.waitingTurn = null
		this.worker?.terminate()
		this.worker = null
		this.holding.lost()
		this.active?.abort()
		this.reads?.abort()
		this.settleProgress()
	}

	checkAgain(view: AllowListView): boolean {
		const newest = this.newest
		if (newest?.key !== listsKey(view.record) || newest.failure?.code !== "LIST_CANCELLED") return false
		newest.failure = null
		return true
	}

	forget(): void {
		this.era++
		this.cancel()
		this.fetching = null
		this.holding.forget()
		this.pending = null
		this.newest = null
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

	/** How long a load of `f`'s lists must still wait: only a held failure but a stop backs off. */
	private waitLeft(f: Fetch): number {
		const held = f.failure
		if (!held) return 0
		const backsOff = HELD_LIST_CODES.has(held.code) && held.code !== "LIST_CANCELLED"
		return Math.max(0, held.at + (backsOff ? backoff(held.code, f.attempts) : 0) - this.d.timer.now())
	}

	/** `code` from `at`, held on `f`, which the caller has checked is the newest fetch, when it is one a fetch holds. */
	private hold(f: Fetch, code: AllowListCode, at: number): AllowListError {
		if (!HOLDS.has(code)) return new AllowListError(code)
		if (HELD_LIST_CODES.has(code) && code !== "LIST_CANCELLED") f.attempts++
		f.failure = { code, at }
		return new AllowListError(code, this.waitLeft(f))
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
		const newest = this.newest
		if (newest?.key === key && newest.failure) throw new AllowListError(newest.failure.code, this.waitLeft(newest))
		throw new AllowListError("LIST_LOADING")
	}

	/** A check of the lists loaded; its failure is held only while their fetch is the newest. */
	private checkLoaded(loaded: AllowListView, label: bigint): Promise<LabelCheck> {
		const key = listsKey(loaded.record)
		const id = this.holding.id
		return this.asActive(async (signal) => {
			try {
				const reply = await this.ask({ kind: "check", key, record: loaded.record, label }, signal)
				if (reply.kind !== "checked") throw new AllowListError("LIST_UNAVAILABLE")
				return reply.result
			} catch (err) {
				const code = codeIn(err)
				const newest = this.newest
				throw newest !== null && newest.id === id ? this.hold(newest, code, this.d.timer.now()) : new AllowListError(code)
			}
		})
	}
}

export const stackAllowList = (d: AllowListDeps): AllowListPort => new StackAllowList(d)
