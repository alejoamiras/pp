/**
 * The allow list for a stack build: the registry's record and its time read at one Aztec block, and each label
 * checked in the page's one allow-list worker against the bot's snapshot of the lists loaded there. Only `load`, which
 * the page runs in the background at its own pace, asks the bot for anything: a check, a send's included, reads the
 * lists loaded, so no request to the bot follows what the user does. Work is keyed by the lists, both roots and both
 * lengths, never the sequence: a re-post of the same lists under a new sequence costs no download and no tree build.
 * A list that failed is loaded again by a later load once its backoff has passed, one whose load was stopped only after
 * a Check again. A record with no list checks nothing and fetches nothing.
 */
import { type Hex, provesAgainst, readRootRecord } from "@pp/label-paths"
import { z } from "zod"
import { type AllowListCode, AllowListError, HELD_LIST_CODES } from "../errors"
import { noListCode } from "../list-post"
import type { AllowListPort, AllowListProgress, AllowListView, RecordCheck, RecordResult, Timer } from "../ports"
import type { LabelCheck } from "../stack-types"
import { type DownloadLimits, downloadSnapshot } from "./snapshot-download"
import { type JobReply, type JobRequest, type ListFailure, listsKey } from "./snapshot-protocol"

/** A failed list's first load again waits this long, each later one twice the last, up to the cap. */
const BACKOFF_MS = 5_000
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
	/** A fresh worker; the page starts one at the first check and again only after a Cancel. */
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

const backoff = (attempts: number) => Math.min(BACKOFF_MS * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS)

type Held = { code: AllowListCode; at: number }

class StackAllowList implements AllowListPort {
	private readonly fetchFn: typeof fetch
	private readonly listeners = new Set<(p: AllowListProgress | null) => void>()
	/** Failures by lists key until a Check again clears them; `attempts` outlives the clear, so the backoff grows. */
	private readonly failures = new Map<string, Held>()
	private readonly attempts = new Map<string, number>()
	private worker: JobWorker | null = null
	/** The lists key of the snapshot the worker holds, and the record a load loaded it for. */
	private loadedKey: string | null = null
	private view: AllowListView | null = null
	/** The load under way, and the calls waiting for the next one to end. */
	private underWay: Promise<boolean> | null = null
	private readonly waiting = new Set<(outcome: AllowListCode | null) => void>()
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

	load(): Promise<boolean> {
		if (this.underWay) return this.underWay
		const before = this.loadedKey
		const ended = (outcome: AllowListCode | null) => {
			this.underWay = null
			for (const f of [...this.waiting]) f(outcome)
			this.waiting.clear()
			return outcome !== null || this.loadedKey !== before
		}
		const mine = this.queued(() => this.loadNow()).then(ended, (err: unknown) =>
			ended(err instanceof AllowListError ? err.code : "LIST_UNAVAILABLE"),
		)
		this.underWay = mine
		return mine
	}

	loaded(): Promise<AllowListView | null> {
		return Promise.resolve(this.underWay ? null : this.view)
	}

	nextLoad(signal?: AbortSignal): Promise<AllowListCode | null> {
		return new Promise((resolve, reject) => {
			if (signal?.aborted) return reject(new AllowListError("LIST_CANCELLED"))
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

	/**
	 * A load's turn: the record now and, unless its lists are loaded, held as failed or stopped, their snapshot loaded.
	 * Answers the failure it held, or `null`.
	 */
	private loadNow(): Promise<AllowListCode | null> {
		return this.asActive(async (signal) => {
			const view = await unlessCancelled(this.viewAt(signal), signal).catch((err: unknown) => {
				throw err instanceof AllowListError ? err : new AllowListError("LIST_UNAVAILABLE")
			})
			if (noListCode(view.record)) return null
			const key = listsKey(view.record)
			if (this.loadedKey === key) {
				this.view = view
				return null
			}
			const held = this.failures.get(key)
			if (held && (held.code === "LIST_CANCELLED" || this.waitLeft(key, held) > 0)) return held.code
			this.failures.delete(key)
			try {
				// False when the record moved to other lists before they could be fetched: the next load reads it.
				if (await this.ensureLoaded(view, key, signal)) this.view = view
				return null
			} catch (err) {
				throw this.failed(key, err instanceof AllowListError ? err.code : "LIST_UNAVAILABLE")
			}
		})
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
			this.progress(null)
		}
	}

	onProgress(f: (p: AllowListProgress | null) => void): () => void {
		this.listeners.add(f)
		return () => void this.listeners.delete(f)
	}

	cancel(): void {
		this.generation++
		this.worker?.terminate()
		this.worker = null
		this.dropLoaded()
		this.active?.abort()
	}

	checkAgain(view: AllowListView): boolean {
		const key = listsKey(view.record)
		if (this.failures.get(key)?.code !== "LIST_CANCELLED") return false
		this.failures.delete(key)
		return true
	}

	private dropLoaded(): void {
		this.loadedKey = null
		this.view = null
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
		// A dead worker never answers: the waiting check fails as unavailable, and the next one starts afresh.
		w.onError(() => {
			if (w !== this.worker) return
			w.terminate()
			this.worker = null
			this.dropLoaded()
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
		if (reply.kind === "progress") throw new AllowListError("LIST_UNAVAILABLE")
		if (reply.kind !== "failed") return reply
		this.dropLoaded()
		throw new AllowListError(FROM_WORKER[reply.failure])
	}

	/** How long a load of `key`'s list must still wait; a stopped one waits for a Check again instead. */
	private waitLeft(key: string, held: Held): number {
		const wait = held.code === "LIST_CANCELLED" ? 0 : backoff(this.attempts.get(key) ?? 0)
		return Math.max(0, held.at + wait - this.d.timer.now())
	}

	private failed(key: string, code: AllowListCode): AllowListError {
		if (!HELD_LIST_CODES.has(code)) return new AllowListError(code)
		if (code !== "LIST_CANCELLED") this.attempts.set(key, (this.attempts.get(key) ?? 0) + 1)
		const held = { code, at: this.d.timer.now() }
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
	 * Whether the worker holds `key`'s lists; false when the record moved off them before they could be fetched. The
	 * lists loaded before stay loaded until the worker takes the new ones.
	 */
	private async ensureLoaded(view: AllowListView, key: string, signal: AbortSignal): Promise<boolean> {
		if (this.loadedKey === key) return true
		// Shown, with its Cancel, from the start: the download comes before the load's first hash.
		this.progress({ hashed: 0, total: 0 })
		const text = await this.snapshotText(view, key, signal)
		if (text === null) return false
		this.dropLoaded()
		await this.ask({ kind: "load", key, text, lists: view.record }, signal)
		this.loadedKey = key
		return true
	}

	/**
	 * `label` under `view` from the lists loaded, while their root is `view`'s or its prior. An absence from lists that
	 * are not `view`'s own says nothing: a post that added may have admitted the label.
	 */
	private async run(view: AllowListView, label: bigint): Promise<LabelCheck> {
		const loaded = this.view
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
		return this.asActive(async (signal) => {
			try {
				const reply = await this.ask({ kind: "check", key, record: loaded.record, label }, signal)
				if (reply.kind !== "checked") throw new AllowListError("LIST_UNAVAILABLE")
				return reply.result
			} catch (err) {
				throw this.failed(key, err instanceof AllowListError ? err.code : "LIST_UNAVAILABLE")
			}
		})
	}
}

export const stackAllowList = (d: AllowListDeps): AllowListPort => new StackAllowList(d)
