import { buildLeanImt } from "@pp/bridge-spec"
import type { Hex, RootRecord } from "@pp/label-paths"
import { type BirthCounts, type BirthScan, MAX_BIRTHS } from "./births/reader"
import { type Decision, decide, L1_CEILING_MARGIN, type L1Block, lagged, type PostArgs } from "./decide"
import { errorText, fixed } from "./error-text"
import type { RecordSigner } from "./record-signer"
import { MAX_HELD_PER_SEQUENCE, type Prepared, type SnapshotBook } from "./server"

/**
 * The `checkpointed` Aztec block a tick pins: every registry read in the tick is at its hash. `checkpoint`, by
 * number and hash, holds it. `proven` is the node's proven tip from the same answer, unverified; absent before the
 * first proven block.
 */
export type AztecTip = {
	number: number
	hash: Hex
	time: bigint
	checkpoint: { number: number; hash: string }
	proven?: { number: number; hash: string }
}

/** What a tick reads and does; the live adapters wrap viem, the Aztec node, the ASP API and the wallet. */
export interface Ports {
	tip(): Promise<AztecTip>
	record(at: Hex): Promise<RootRecord>
	/** The registry's poster at `at`, as a field. */
	poster(at: Hex): Promise<bigint>
	/** The newest Ethereum block whose time is not after `aztecTime`, at or below block `maxNumber`. */
	selectL1(aztecTime: bigint, maxNumber: bigint): Promise<L1Block | null>
	/** The Ethereum block that carried `tip`'s checkpoint, as the Aztec node saw it; throws when the node names none. */
	l1PublishBlock(tip: AztecTip): Promise<bigint>
	/** `latestASPRoot()` at `e`; `null` while the association set is empty. */
	aspRootAt(e: L1Block): Promise<bigint | null>
	/** The root the ASP API claims for the set it serves now. */
	aspRoot(): Promise<bigint>
	/** The ASP API's current leaves, in its order. */
	aspLeaves(): Promise<bigint[]>
	/**
	 * Approved birth leaves as of `tip`, with the scan's counts; `leaves` is null while a judgment or a payment window
	 * short of `tip` holds the list.
	 */
	birthLeaves(tip: AztecTip): Promise<BirthScan>
	/**
	 * Sends `post_root` and resolves once it is checkpointed, with its block's time. Calls `sent` once, when the
	 * node has acknowledged the transaction with its hash, before waiting; never when the send fails before that,
	 * even if the node took the transaction and only its acknowledgement was lost.
	 */
	post(args: PostArgs, sent: () => void): Promise<{ inclusionTime: bigint }>
	log(event: string, fields?: Record<string, unknown>): void
}

type Halt =
	| "not_poster"
	| "no_l1_block"
	| "empty_set"
	| "asp_root_mismatch"
	| "size_mismatch"
	| "matched_block_unconfirmed"
	| "births_pending"
/**
 * A landed post carries the record read after it, `null` when that read failed or found another sequence: `post_root`
 * derives the prior root, so the arguments alone do not give the record. `asp_deferred`: the ASP API is needed but its
 * request floor has not passed; not logged, since it repeats every tick.
 */
export type TickResult =
	| { post: true; args: PostArgs; landed: RootRecord | null }
	| (Decision & { post: false })
	| { post: false; reason: Halt | "asp_deferred" | "error" }

/** The part of a tick that was running, as `tick_failed` and `tick_abandoned` name it: each read, the API attempt, then the send. */
export type Step = "tip" | "record" | "poster" | "l1Ceiling" | "l1Block" | "aspRootAt" | "aspApi" | "births" | "sign" | "post"

type Pool = { root: bigint; leaves: bigint[] }
/** The leaves behind a pair of roots: the pool list in the ASP's order, the birth list sorted. */
type Lists = { pool: readonly bigint[]; birth: readonly bigint[] }
/** A pair of roots and the lists behind them. */
type Known = { poolRoot: bigint; birthRoot: bigint; lists: Lists }
type PendingSend = Known & { sequence: bigint; readTime: bigint }
type Shape = Pick<RootRecord, "poolRoot" | "birthRoot" | "poolSize" | "birthSize">

const shape = (k: Known): Shape => ({
	poolRoot: k.poolRoot,
	birthRoot: k.birthRoot,
	poolSize: BigInt(k.lists.pool.length),
	birthSize: BigInt(k.lists.birth.length),
})

/** Whether `k`'s lists are the ones `r` names: by roots and lengths, since a LeanIMT root also names a collapsed list. */
const sameShape = (a: Shape, b: Shape): boolean =>
	a.poolRoot === b.poolRoot && a.birthRoot === b.birthRoot && a.poolSize === b.poolSize && a.birthSize === b.birthSize

const isOf = (k: Known, r: Shape): boolean => sameShape(shape(k), r)

/** Sends held in `pending`, and sequences in `evicted`, in all: sends go at the sequence after the record's. */
const MAX_PENDING_SENDS = 2 * MAX_HELD_PER_SEQUENCE

const later = (a: bigint | null | undefined, b: bigint): bigint => (a === null || a === undefined || b > a ? b : a)

/**
 * A birth scan: its sorted leaves, `null` while a judgment or a short payment window holds the list (with the read
 * failure, if any), or a rejection.
 */
type Scan = { leaves: bigint[] | null; error?: unknown } | { leaves: null; failed: { thrown: unknown } }

/** A set and the block to post it at; `earlier` when that block was matched on an earlier tick. */
type ListAt = { pool: Pool; e: L1Block; earlier: boolean }

const ascending = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0)

const drops = (before: readonly bigint[], after: readonly bigint[]): boolean => {
	const kept = new Set(after)
	return before.some((leaf) => !kept.has(leaf))
}

const ROOT_MISMATCH = {
	why: "the ASP's leaves do not hash to the selected Ethereum block's root; around an update either side can lead",
	next: "nothing is posted and /latest keeps a snapshot this process holds; the bot asks the API's root again on a later tick, no sooner than its request floor, and downloads the leaves when that root is not the one of the set it holds (or once, when Ethereum's root moved within the floor of a matched tick's ask); if this persists, compare the API's leaves with the registry's root",
}

const SIZE_MISMATCH = {
	why: "a posted root now comes with a list of another length; one root has one honest list, so one of the two is collapsed",
	next: "the bot downloads the feed again on a later tick, no sooner than its request floor, and the halt clears once the lengths agree; otherwise compare both lists with the ASP's published list: if the feed is wrong, fix it; if the posted length is wrong, fix the feed first, then the admin calls set_poster, which clears the record, and the bot posts again",
}

type Sized = { list: "pool" | "birth"; root: bigint; posted: bigint; postedSize: bigint; size: number }

/** A list that builds to the record's root at another length than the record's. */
function sizeMismatch({ list, root, posted, postedSize, size }: Sized): Record<string, unknown> | null {
	return posted !== 0n && posted === root && postedSize !== BigInt(size) ? { list, root, postedSize, size, ...SIZE_MISMATCH } : null
}

/** The poster's state lives in memory only: a restart rebuilds it from the chain and the ASP. */
export class Poster {
	/** The set last found to be the API's current one while it built the selected block's root. */
	private pool: Pool | null = null
	/** The set the API served at the last download, matched or not; kept while the API's root stays its root. */
	private held: Pool | null = null
	private lastChangeReadTime: bigint | null = null
	/** The record whose lists this process last knew, from its own post or the lists in hand, and those lists. */
	private posted: Known | null = null
	/** List-changing posts sent but not known to have landed, with their read times; see `notePending` for the bound. */
	private pending: PendingSend[] = []
	/** Per sequence, the latest read of a send dropped from `pending` at its bound, which may still land unseen. */
	private evicted = new Map<bigint, bigint>()
	/** The newest selected block at which `pool` was matched, where a bot with a cadence can still post it. */
	private poolAt: L1Block | null = null
	/** Whether a list change has been held since the last landed post. */
	private holding = false
	private lastAsk = Number.NEGATIVE_INFINITY
	/**
	 * The answer of the steady-state ask that started the running floor, for one attempt in that floor. Cleared when
	 * an attempt or another ask starts, so a failed ask lends nothing; a reset's `drop` keeps it for the recovery.
	 */
	private lent: bigint | undefined
	/** The Aztec time at which the API last named `pool`'s root as its own; `null` while no set is matched. */
	private confirmedAt: bigint | null = null
	/** The sequence of the cleared record last read, or `null` when it was not cleared. */
	private resetAt: bigint | null = null
	/**
	 * The running tick: its start, its birth counts once scanned, its duration when it decided, and whether the stop
	 * had come when a failure first surfaced, before the ask that follows a decision.
	 */
	private ctx: { started: number; step: Step; counts?: BirthCounts; decidedMs?: number; stoppedAtFailure?: boolean } = {
		started: 0,
		step: "tip",
	}
	/** The sorted birth leaves and root last built, rebuilt only when the leaves differ. */
	private births: { leaves: bigint[]; root: bigint } | null = null
	/** The birth list the registry's record last named that this process held, for the signer; none under a zero root. */
	private registryBirth: { leaves: readonly bigint[]; root: bigint } | null = null
	/** The lowest pending count since it last dropped, and the ticks since then; `warned` once per stall. */
	private stall = { lowest: Number.POSITIVE_INFINITY, ticks: 0, warned: false }
	private unresolvedTicks = 0

	/**
	 * `aspFloorMs` (default 0) is the least time between two requests of the ASP API's root, counted from the
	 * start of each. An attempt asks the API's root, and downloads the leaves in the same attempt when that root
	 * is not the held set's; in the floor of a matched tick's ask it takes that ask's answer (`apiRootFor`).
	 * `now` (default `performance.now()`) must be monotonic. `listCadenceSec`
	 * (default 0) is the least Aztec chain time between two list-changing posts, read times on both sides.
	 * A tick that takes longer than `tickWarnSec` (default 300) to decide writes `tick_slow`; pending births
	 * that stop falling, and unresolved ones, warn after `pendingStallTicks` ticks (default 10). A tick that fails
	 * once `stopping` returns true writes `tick_abandoned` instead of `tick_failed`, since teardown stops the
	 * wallet and the reads under a running tick.
	 */
	constructor(
		private readonly ports: Ports,
		private readonly book: SnapshotBook,
		private readonly opts: {
			self: bigint
			inclusionMarginSec: bigint
			aspFloorMs?: number
			now?: () => number
			listCadenceSec?: bigint
			tickWarnSec?: number
			pendingStallTicks?: number
			stopping?: () => boolean
			/** Signs each fresh observation when due, whichever account posts (D7 timed). */
			signer?: RecordSigner
		},
	) {}

	/** One tick; the caller never runs two at once. A failed read or send is one log line and a skipped tick. */
	async tick(postNow = false): Promise<TickResult> {
		this.ctx = { started: this.now(), step: "tip" }
		try {
			return await this.run(postNow)
		} catch (e) {
			const abandoned = this.ctx.stoppedAtFailure ?? this.stopping()
			this.log(abandoned ? "tick_abandoned" : "tick_failed", { step: this.ctx.step, error: errorText(e) })
			return { post: false, reason: "error" }
		} finally {
			const ms = this.ctx.decidedMs ?? this.elapsedMs()
			const limitSec = this.opts.tickWarnSec ?? 300
			if (ms > limitSec * 1000) this.log("tick_slow", { decisionMs: ms, limitSec })
		}
	}

	private now(): number {
		return this.opts.now ? this.opts.now() : performance.now()
	}

	private stopping(): boolean {
		return this.opts.stopping?.() ?? false
	}

	private elapsedMs(): number {
		return Math.max(0, Math.round(this.now() - this.ctx.started))
	}

	/** Every line the poster writes carries the tick's duration so far and, once the births are scanned, their counts. */
	private log(event: string, fields: Record<string, unknown> = {}): void {
		this.ports.log(event, { ...fields, tickMs: this.elapsedMs(), ...this.ctx.counts })
	}

	/** Warns once when pending births stop falling, and once when unresolved ones persist, for `pendingStallTicks` ticks. */
	private watch(c: BirthCounts): void {
		const limit = this.opts.pendingStallTicks ?? 10
		if (c.pending === 0) this.stall = { lowest: Number.POSITIVE_INFINITY, ticks: 0, warned: false }
		else if (c.pending < this.stall.lowest) this.stall = { lowest: c.pending, ticks: 0, warned: false }
		else if (++this.stall.ticks >= limit && !this.stall.warned) {
			this.stall.warned = true
			this.log("births_stalled", { lowest: this.stall.lowest, ticks: this.stall.ticks })
		}
		this.unresolvedTicks = c.unresolved === 0 ? 0 : this.unresolvedTicks + 1
		if (this.unresolvedTicks === limit) this.log("births_unresolved", { ticks: limit })
	}

	private birthRoot(sorted: bigint[]): bigint {
		const last = this.births
		if (last && last.leaves.length === sorted.length && last.leaves.every((l, i) => l === sorted[i])) return last.root
		const root = buildLeanImt(sorted).root
		this.births = { leaves: sorted, root }
		return root
	}

	private async run(postNow: boolean): Promise<TickResult> {
		const p = this.ports
		const tip = await p.tip()
		this.clampChangeReadTime(tip)
		this.ctx.step = "record"
		const record = await p.record(tip.hash)
		this.noteReset(record)
		// Before any other read can fail: after `set_poster` clears the roots, `/latest` must stop serving.
		this.book.setCurrent(record)
		this.book.prune(record)
		this.ctx.step = "poster"
		const poster = await p.poster(tip.hash)
		// A signer reads on to sign its observation; only the post needs the poster's role.
		const notPoster = poster === this.opts.self ? null : { poster: `0x${poster.toString(16)}` }
		if (notPoster && !this.opts.signer) return this.halt("not_poster", notPoster)
		// A send whose acknowledgement was lost can land without its body; after a restart, until this tick holds it.
		if (record.poolRoot !== 0n && !this.book.servesLatest(record.sequence)) {
			this.log("record_unheld", { sequence: record.sequence, poolRoot: record.poolRoot, birthRoot: record.birthRoot })
		}
		// Before `listAt`, whose fallback reads the record's lists, which a landed send may name.
		this.noteLanded(record)
		this.ctx.step = "l1Ceiling"
		const l1Ceiling = await p.l1PublishBlock(tip)
		this.ctx.step = "l1Block"
		const selected = await p.selectL1(tip.time, l1Ceiling)
		if (!selected) return this.halt("no_l1_block", { aztecTime: tip.time })
		// A guard, since `selectL1` stays at or below the ceiling: before the block can be held or kept as the
		// fallback for a later post.
		if (selected.number > l1Ceiling + L1_CEILING_MARGIN) {
			this.log("l1_block_ahead", { sequence: record.sequence, l1Block: selected.number, l1Hash: selected.hash, l1Ceiling })
			return { post: false, reason: "l1_block_ahead" }
		}
		this.ctx.step = "aspRootAt"
		const root = await p.aspRootAt(selected)
		if (root === null) return this.halt("empty_set", { l1Block: selected.number })
		const matched = this.pool?.root === root
		this.ctx.step = "aspApi"
		const at = this.listAt(await this.poolFor(root, tip.time), selected, record)
		if (at === "deferred") return { post: false, reason: "asp_deferred" }
		if (!at) return { post: false, reason: "asp_root_mismatch" }
		try {
			return await this.decideOn(tip, record, at, postNow, l1Ceiling, notPoster)
		} catch (e) {
			this.ctx.stoppedAtFailure = this.stopping()
			throw e
		} finally {
			// After the decision, a failed send included, so the ask never counts toward a post's lag or `tick_slow`;
			// never once teardown has begun.
			this.ctx.decidedMs ??= this.elapsedMs()
			if (!this.stopping() && matched && this.pool?.root === root) await this.confirm(this.pool, selected, tip.time)
		}
	}

	/**
	 * An Aztec rewind brings the pinned time back: counted from no later than the tip, the cadence never holds a change
	 * longer than itself.
	 */
	private clampChangeReadTime(tip: AztecTip): void {
		if (this.lastChangeReadTime !== null && this.lastChangeReadTime > tip.time) this.lastChangeReadTime = tip.time
	}

	/**
	 * `set_poster` clears at a sequence of its own, so a cleared sequence names one reset: a list cached before it
	 * is dropped once, and one fetched since is reused while the chain's root stays the same. A second reset drops
	 * that list too, and a reset forgets the sends outstanding before it.
	 */
	private noteReset(record: RootRecord): void {
		const resetAt = record.poolRoot === 0n ? record.sequence : null
		if (resetAt !== null && resetAt !== this.resetAt) {
			this.drop()
			this.pending = []
			this.evicted.clear()
			this.posted = null
		}
		this.resetAt = resetAt
	}

	/** Builds the birth set as of `tip`, then decides and, when it says so, posts `at.pool` at `at.e` with it. */
	private async decideOn(
		tip: AztecTip,
		record: RootRecord,
		at: ListAt,
		postNow: boolean,
		l1Ceiling: bigint,
		notPoster: Record<string, unknown> | null,
	): Promise<TickResult> {
		const { pool, e } = at
		// The feed must not replace a length the record already holds for its root, for the signer either.
		const poolSize = { root: pool.root, posted: record.poolRoot, postedSize: record.poolSize, size: pool.leaves.length }
		const poolMismatch = sizeMismatch({ list: "pool", ...poolSize })
		// Before the scan when the registry's births are in hand without it, so a slow scan costs no signature.
		const signed = !poolMismatch && (await this.sign(tip, record, at, null))
		const scan = await this.scanBirths(tip)
		if (poolMismatch) return this.mismatched(poolMismatch)
		if (!signed) await this.sign(tip, record, at, scan)
		if (notPoster) return this.halt("not_poster", notPoster)
		const birthLeaves = this.birthsFor(scan, record, pool)
		if (!Array.isArray(birthLeaves)) return birthLeaves
		const birthRoot = this.birthRoot(birthLeaves)
		const birthSize = { root: birthRoot, posted: record.birthRoot, postedSize: record.birthSize, size: birthLeaves.length }
		const birthMismatch = sizeMismatch({ list: "birth", ...birthSize })
		if (birthMismatch) return this.mismatched(birthMismatch)
		this.holdCurrent(record, pool, birthLeaves, birthRoot)
		// Lists the record already holds end a hold, as when a post that timed out lands later.
		if (pool.root === record.poolRoot && birthRoot === record.birthRoot) this.holding = false

		const d = decide({
			record,
			aztecTime: tip.time,
			e,
			l1Ceiling,
			poolRoot: pool.root,
			birthRoot,
			poolSize: BigInt(pool.leaves.length),
			birthSize: BigInt(birthLeaves.length),
			lastChangeReadTime: this.lastChangeReadTime,
			listCadenceSec: this.cadence(),
			removes: this.removes(record, pool, birthLeaves, birthRoot),
			keepPrior: this.keepPrior(record, pool, birthLeaves),
			postNow,
			inclusionMarginSec: this.opts.inclusionMarginSec,
			tickElapsedSec: this.elapsedSec(),
		})
		this.ctx.decidedMs = this.elapsedMs()
		if (!d.post) return this.skip(d, record, e, tip.time, l1Ceiling)
		this.ctx.step = "aspRootAt"
		if (at.earlier && !(await this.stillMatched(at))) return { post: false, reason: "matched_block_unconfirmed" }
		this.ctx.step = "post"
		return this.send(d, record, { pool, birthLeaves }, tip.time)
	}

	/**
	 * A cached pool list builds to the root, which the API still claims, so only a forced download can bring back the
	 * honest one. A birth list comes from the intake, which the drop does not read again.
	 */
	private mismatched(fields: Record<string, unknown>): TickResult {
		this.drop()
		return this.halt("size_mismatch", fields)
	}

	/** A decision not to post: a held change starts or keeps its hold; any other reason but no change is logged. */
	private skip(d: Decision & { post: false }, record: RootRecord, e: L1Block, readTime: bigint, l1Ceiling: bigint): TickResult {
		if (d.reason === "list_held") this.hold(record, e, readTime)
		else if (d.reason !== "unchanged") this.log(d.reason, { sequence: record.sequence, l1Block: e.number, l1Hash: e.hash, l1Ceiling })
		return d
	}

	private elapsedSec(): bigint {
		return BigInt(Math.ceil(this.elapsedMs() / 1000))
	}

	/**
	 * Reads a block matched on an earlier tick again before it is signed, since a reorg may have dropped it.
	 * A failed read, as for a block no longer canonical, keeps the block for a later tick; a root that differs
	 * forgets it.
	 */
	private async stillMatched(at: ListAt): Promise<boolean> {
		let root: bigint | null | undefined
		try {
			root = await this.ports.aspRootAt(at.e)
		} catch {
			root = undefined
		}
		if (root === at.pool.root) return true
		if (root !== undefined) this.poolAt = null
		this.halt("matched_block_unconfirmed", { l1Block: at.e.number, read: root !== undefined })
		return false
	}

	/**
	 * Sends `d`'s post and, once it lands, moves the clocks it starts and reads the record it made. The body is built
	 * first, since that rebuilds both trees, then the lag is checked again with the time spent: a skip changes nothing.
	 */
	private async send(
		d: Decision & { post: true },
		record: RootRecord,
		lists: { pool: Pool; birthLeaves: bigint[] },
		readTime: bigint,
	): Promise<TickResult> {
		const { args } = d
		const body = { sequence: args.sequence, poolRoot: args.poolRoot, birthRoot: args.birthRoot, poolLeaves: lists.pool.leaves }
		const prepared = this.book.prepare({ ...body, birthLeaves: lists.birthLeaves })
		if (lagged(readTime, this.elapsedSec(), this.opts.inclusionMarginSec, args.rootTime)) {
			this.log("lag", { sequence: record.sequence, l1Block: args.l1Block, atSend: true })
			return { post: false, reason: "lag" }
		}
		const changes = args.poolRoot !== record.poolRoot || args.birthRoot !== record.birthRoot
		const sent = { poolRoot: args.poolRoot, birthRoot: args.birthRoot, lists: { pool: lists.pool.leaves, birth: lists.birthLeaves } }
		if (changes) this.notePending({ sequence: args.sequence, ...sent, readTime })
		// Held once the node acknowledges the transaction: the record names the sequence once the post is proposed,
		// before `post` resolves at the checkpoint. A send that fails before then holds nothing, so one whose
		// acknowledgement was lost can land without a body here; `holdCurrent` holds it again while the lists match.
		const { inclusionTime } = await this.ports.post(args, () => this.install(prepared))
		this.book.setCurrent(args)
		this.posted = sent
		if (changes) this.lastChangeReadTime = readTime
		this.forgetThrough(args.sequence)
		const held = this.holding
		this.holding = false
		const landed = await this.landed(args)
		// A retiring post stops serving the bodies it retired now, not at the next tick.
		if (landed) this.book.prune(landed)
		const prior = landed ? { priorRoot: landed.priorRoot } : {}
		this.log("posted", { ...args, readTime, inclusionTime, age: inclusionTime - args.rootTime, ...prior, ...(held ? { held } : {}) })
		return { post: true, args, landed }
	}

	/** The record at the checkpointed tip when it is this send's, at its sequence with its roots and lengths; `null` otherwise or when a read fails. */
	private async landed(args: PostArgs): Promise<RootRecord | null> {
		try {
			const r = await this.ports.record((await this.ports.tip()).hash)
			return r.sequence === args.sequence && sameShape(r, args) ? r : null
		} catch {
			return null
		}
	}

	/** Holds a sent post's body; one dropped at the bound is logged, since its record would have no body here. */
	private install(p: Prepared): void {
		const dropped = this.book.install(p)
		if (!dropped) return
		try {
			this.log("body_dropped", { sequence: p.sequence, poolRoot: dropped.poolRoot, birthRoot: dropped.birthRoot })
		} catch {
			// Runs between the broadcast and the wait: a logger that cannot write loses the line, never the wait.
		}
	}

	/**
	 * A change post whose send failed may still have landed: a record at its sequence with its roots says so, and it
	 * starts the cadence. So may one dropped at the bound, whose roots are gone: a record at its sequence with roots no
	 * held send has, and not a reset, starts the cadence from the latest read dropped there. A pending post at or below
	 * the record's sequence can no longer land.
	 */
	private noteLanded(record: RootRecord): void {
		const ours = this.pending.find((s) => s.sequence === record.sequence && isOf(s, record))
		const evicted = record.poolRoot === 0n ? undefined : this.evicted.get(record.sequence)
		this.forgetThrough(record.sequence)
		if (ours) this.posted = ours
		const landed = ours?.readTime ?? evicted
		if (landed === undefined) return
		this.lastChangeReadTime = later(this.lastChangeReadTime, landed)
		this.holding = false
	}

	/** Forgets every send, held or dropped, at or below `sequence`. */
	private forgetThrough(sequence: bigint): void {
		this.pending = this.pending.filter((s) => s.sequence > sequence)
		for (const k of [...this.evicted.keys()]) if (k <= sequence) this.evicted.delete(k)
	}

	/**
	 * Notes a list-changing send once per pair of lists at its sequence, with the latest read of the pair, since any of
	 * its sends may be the one that lands. Past {@link MAX_HELD_PER_SEQUENCE} pairs at one sequence, or
	 * {@link MAX_PENDING_SENDS} in all, the oldest is dropped into `evicted`, which leaves the cadence alone until a
	 * record at its sequence shows it may have landed.
	 */
	private notePending(s: PendingSend): void {
		const same = this.pending.find((p) => p.sequence === s.sequence && isOf(p, shape(s)))
		if (same) {
			same.readTime = later(same.readTime, s.readTime)
			return
		}
		this.pending.push(s)
		for (let oldest = this.overBound(s.sequence); oldest; oldest = this.overBound(s.sequence)) {
			this.pending = this.pending.filter((p) => p !== oldest)
			// Re-set last, so the bound on `evicted` drops the sequence dropped into longest ago.
			const was = this.evicted.get(oldest.sequence)
			this.evicted.delete(oldest.sequence)
			this.evicted.set(oldest.sequence, later(was, oldest.readTime))
			const [first] = this.evicted.keys()
			if (this.evicted.size > MAX_PENDING_SENDS && first !== undefined) this.evicted.delete(first)
		}
	}

	/** The send to drop: the oldest at `sequence` past its bound, else the oldest of all past theirs. */
	private overBound(sequence: bigint): PendingSend | undefined {
		const at = this.pending.filter((p) => p.sequence === sequence)
		if (at.length > MAX_HELD_PER_SEQUENCE) return at[0]
		return this.pending.length > MAX_PENDING_SENDS ? this.pending[0] : undefined
	}

	private cadence(): bigint {
		return this.opts.listCadenceSec ?? 0n
	}

	/**
	 * Whether posting these lists over `record` drops a leaf from a list it holds, which a cadence must not hold back.
	 * Known limit: a record whose lists this process does not know, as a send dropped at its bound that landed or an
	 * older record an Aztec rewind brought back, reads as no removal, so a change over it keeps the cadence's rules.
	 */
	private removes(record: RootRecord, pool: Pool, birthLeaves: bigint[], birthRoot: bigint): boolean {
		const k = this.known(record)
		if (this.cadence() === 0n || !k) return false
		return this.poolDrops(record, pool) || (birthRoot !== record.birthRoot && drops(k.lists.birth, birthLeaves))
	}

	/**
	 * `post_root`'s `keep_prior`: the record's root when this process knows the record's lists and neither list to post
	 * drops a leaf of them, else 0, which retires the record's root. Unknown lists retire, so a change this process
	 * cannot judge never keeps a dropped label spendable; naming the record judged makes `post_root` retire a record
	 * swapped in meanwhile.
	 */
	private keepPrior(record: RootRecord, pool: Pool, birthLeaves: readonly bigint[]): bigint {
		const k = this.known(record)
		return k && !drops(k.lists.pool, pool.leaves) && !drops(k.lists.birth, birthLeaves) ? record.root : 0n
	}

	/**
	 * The birth scan as of `tip`, its leaves sorted. A scan that rejects is kept as `failed`, whatever it rejected with,
	 * `undefined` included, for `birthsFor` to judge; so is a list longer than one tree holds, which no root can name.
	 */
	private async scanBirths(tip: AztecTip): Promise<Scan> {
		this.ctx.step = "births"
		let scan: BirthScan
		try {
			scan = await this.ports.birthLeaves(tip)
		} catch (thrown) {
			return { leaves: null, failed: { thrown } }
		}
		this.ctx.counts = scan.counts
		this.watch(scan.counts)
		if (scan.leaves && scan.leaves.length > MAX_BIRTHS) {
			const thrown = fixed(new Error(`births: ${scan.leaves.length} leaves, past the ${MAX_BIRTHS} one tree holds`))
			return { leaves: null, failed: { thrown } }
		}
		return { leaves: scan.leaves ? [...scan.leaves].sort(ascending) : null, error: scan.error }
	}

	/**
	 * Signs the tick's observation when the signer finds it due. Only a set matched at the selected block itself is an
	 * observation: a set held from an earlier tick is not, and a stopping bot signs nothing. The birth list is the
	 * registry's at the tip, so a birth reaches a signature once the registry holds it. A pending judgment does not
	 * prevent signing a pool change when the registered birth list matches the signer's cached registry, posted, or
	 * last-built list, or when the registered birth root is zero. With no list for the registry's birth root in hand, it
	 * signs nothing. Without `scan`, it answers `false`, having done nothing, when only the scan could name the
	 * registry's births.
	 */
	private async sign(tip: AztecTip, record: RootRecord, at: ListAt, scan: Scan | null): Promise<boolean> {
		const signer = this.opts.signer
		if (!signer || at.earlier || this.stopping()) return true
		this.ctx.step = "sign"
		const birth = this.registryBirths(record, scan)
		if (!birth && !scan) return false
		if (!birth) {
			this.log("record_unsigned", { reason: "births_unheld", birthRoot: record.birthRoot, l1Block: at.e.number })
			return true
		}
		const o = { aztecTime: tip.time, sequence: record.sequence, e: at.e, pool: at.pool.leaves, poolRoot: at.pool.root, birth }
		const out = await signer.observe(o, this.elapsedSec())
		if ("signed" in out) {
			const r = out.signed.signed.record
			this.log("record_signed", { root: r.root, priorRoot: r.priorRoot, l1Block: r.l1Block, signedAt: out.signed.signed.signedAt })
		} else if (out.skipped !== "not_due") this.log("record_unsigned", { reason: out.skipped, l1Block: at.e.number })
		return true
	}

	/**
	 * The birth list `record` names: empty under a zero root, else one this process holds at the record's root and
	 * length (the registry's it last held, the one it last posted, the one it last built, or the scan's), else `null`, as
	 * after a restart with other tokens configured.
	 */
	private registryBirths(record: RootRecord, scan: Scan | null): readonly bigint[] | null {
		if (record.birthRoot === 0n) {
			this.registryBirth = null
			return []
		}
		const names = (leaves: readonly bigint[], root: () => bigint) =>
			BigInt(leaves.length) === record.birthSize && root() === record.birthRoot
		const slot = this.registryBirth
		// The births it posted, matched alone: another account may have posted another pool over them since.
		const posted = this.posted
		const built = this.births
		let leaves: readonly bigint[] | null = null
		if (slot && names(slot.leaves, () => slot.root)) leaves = slot.leaves
		else if (posted && names(posted.lists.birth, () => posted.birthRoot)) leaves = posted.lists.birth
		// Before the scan's check, which rebuilds the memo.
		else if (built && names(built.leaves, () => built.root)) leaves = built.leaves
		else if (scan?.leaves && names(scan.leaves, () => this.birthRoot(scan.leaves ?? []))) leaves = scan.leaves
		if (leaves) this.registryBirth = { leaves, root: record.birthRoot }
		return leaves
	}

	/**
	 * The birth list to post: the scan's, sorted. A set missing an unjudged birth would drop it from the next root, so
	 * while a judgment holds the list or the scan fails, only a pool change that may drop a leaf posts, with the record's
	 * own birth list; otherwise a held scan halts the tick and a failed one throws, at the births step.
	 */
	private birthsFor(scan: Scan, record: RootRecord, pool: Pool): bigint[] | TickResult {
		this.ctx.step = "births"
		if ("failed" in scan) {
			const { thrown } = scan.failed
			// A scan cut short by teardown stays a failure: nothing posts once teardown has begun.
			const kept = this.stopping() ? null : this.birthsForRemoval(record, pool)
			if (!kept) throw thrown
			this.log("births_pending", { error: errorText(thrown), removal: true })
			return kept
		}
		if (scan.leaves) return scan.leaves
		const pending = scan.error === undefined ? {} : { error: errorText(scan.error) }
		const kept = this.birthsForRemoval(record, pool)
		if (!kept) return this.halt("births_pending", pending)
		this.log("births_pending", { ...pending, removal: true })
		return kept
	}

	/**
	 * The record's own birth list, sorted, when `pool` may drop a leaf of its pool list: a known removal, or any
	 * change over a pool list this process does not know beside an empty birth list, which a zero root names.
	 * Else `null`.
	 */
	private birthsForRemoval(record: RootRecord, pool: Pool): bigint[] | null {
		const k = this.known(record)
		if (k) return this.poolDrops(record, pool) ? [...k.lists.birth] : null
		return record.poolRoot !== 0n && record.birthRoot === 0n && pool.root !== record.poolRoot ? [] : null
	}

	/** Whether `pool` drops a leaf from the pool list `record` holds, when this process knows that list. */
	private poolDrops(record: RootRecord, pool: Pool): boolean {
		const k = this.known(record)
		return k !== null && pool.root !== record.poolRoot && drops(k.lists.pool, pool.leaves)
	}

	private known(record: RootRecord): Known | null {
		return this.posted && isOf(this.posted, record) ? this.posted : null
	}

	/** Logs a hold once, when it starts; the post that ends it says `held`. */
	private hold(record: RootRecord, e: L1Block, aztecTime: bigint): void {
		if (this.holding) return
		this.holding = true
		this.log("list_held", {
			sequence: record.sequence,
			l1Block: e.number,
			dueAt: (this.lastChangeReadTime ?? aztecTime) + this.cadence(),
		})
	}

	/**
	 * The set matched at the selected block. With a cadence, when an attempt finds no set matching there,
	 * as while the operator's root moves faster than the selected block, the last matched set at the newest
	 * block where it matched, so a held change still posts and holding never costs a post the bot could have
	 * made. A deferred attempt waits for the floor instead, which can bring a newer set to batch, unless that
	 * set drops a label the record holds. Without a cadence the bot keeps its old behaviour.
	 */
	private listAt(matched: Pool | "deferred" | null, selected: L1Block, record: RootRecord): ListAt | "deferred" | null {
		if (matched !== null && matched !== "deferred") {
			this.poolAt = selected
			return { pool: matched, e: selected, earlier: false }
		}
		if (this.cadence() === 0n || !this.pool || !this.poolAt) return matched
		if (matched === "deferred" && !this.poolDrops(record, this.pool)) return matched
		return { pool: this.pool, e: this.poolAt, earlier: true }
	}

	/**
	 * A matched root reuses its leaves; the tick asks the API's root for it after deciding (`confirm`). Any other
	 * root takes one attempt: the API's root, or in the floor of that ask its answer (`apiRootFor`), then the leaves
	 * when that root is not the held set's or `apiRootFor` dropped the held set. A set is used only when it is the
	 * API's current one by this attempt's answer: just downloaded, or what that answer names.
	 */
	private async poolFor(root: bigint, aztecTime: bigint): Promise<Pool | "deferred" | null> {
		if (this.pool?.root === root) return this.pool
		const apiRoot = await this.apiRootFor(root, aztecTime)
		if (apiRoot === undefined) return "deferred"
		const fetched = this.held?.root !== apiRoot
		if (fetched) {
			const leaves = await this.ports.aspLeaves()
			this.held = { root: buildLeanImt(leaves).root, leaves }
		}
		const held = this.held as Pool
		if (held.root !== root) {
			this.halt("asp_root_mismatch", { chainRoot: root, aspRoot: held.root, apiRoot, fetched, ...ROOT_MISMATCH })
			return null
		}
		this.pool = held
		this.confirmedAt = aztecTime
		return held
	}

	/**
	 * The API's root for an attempt at Ethereum's `root`, or `undefined` while the floor holds. In the floor of a
	 * steady-state ask that got an answer, the attempt asks nothing more and takes that answer, so the ask holds no
	 * root change back; after a failed ask the change waits for the floor. When that answer was the matched set's
	 * root, Ethereum's root has moved off it since and the API may have too, so the held set is dropped and the
	 * leaves downloaded, an unchanged list when Ethereum leads the API. The ask and the attempt make the floor's one
	 * attempt: one root request, at most one download.
	 */
	private async apiRootFor(root: bigint, aztecTime: bigint): Promise<bigint | undefined> {
		const lent = this.lent
		this.lent = undefined
		if (this.ask()) {
			const apiRoot = await this.ports.aspRoot()
			if (apiRoot === this.pool?.root) this.confirmedAt = aztecTime
			return apiRoot
		}
		if (lent !== undefined && lent === this.pool?.root && lent !== root) this.held = null
		return lent
	}

	/** Starts an attempt when the request floor allows one; the floor counts from each start, failed ones too. */
	private ask(): boolean {
		const now = this.now()
		if (now - this.lastAsk < (this.opts.aspFloorMs ?? 0)) return false
		this.lastAsk = now
		return true
	}

	/**
	 * Asks the API's root while Ethereum's at block `e` is the matched set's, so a post of that set does not rest on
	 * the Ethereum endpoint alone. Another root, or no answer, is logged with the Aztec time since the API last named
	 * the matched one (0 when the pinned block's time went back); neither stops a post. Never throws.
	 */
	private async confirm(pool: Pool, e: L1Block, aztecTime: bigint): Promise<void> {
		if (!this.ask()) return
		this.lent = undefined
		const since = this.confirmedAt
		const sinceSec = since === null ? null : aztecTime > since ? aztecTime - since : 0n
		const fields = { chainRoot: pool.root, l1Block: e.number, l1Hash: e.hash, sinceSec }
		let apiRoot: bigint
		try {
			apiRoot = await this.ports.aspRoot()
		} catch (error) {
			this.log("asp_root_unconfirmed", { ...fields, error: errorText(error) })
			return
		}
		this.lent = apiRoot
		if (apiRoot === pool.root) this.confirmedAt = aztecTime
		else this.log("asp_root_differs", { ...fields, apiRoot })
	}

	/** Forgets the feed's sets. Outstanding sends stay: a feed that mismatches says nothing about what can still land. */
	private drop(): void {
		this.pool = null
		this.confirmedAt = null
		this.poolAt = null
		this.held = null
		this.holding = false
	}

	/** Serves the current record when its roots and lengths are the lists this process holds, as after a restart. */
	private holdCurrent(record: RootRecord, pool: Pool, birthLeaves: bigint[], birthRoot: bigint): void {
		const ours =
			record.poolRoot === pool.root &&
			record.birthRoot === birthRoot &&
			record.poolSize === BigInt(pool.leaves.length) &&
			record.birthSize === BigInt(birthLeaves.length)
		if (ours) this.posted = { poolRoot: pool.root, birthRoot, lists: { pool: pool.leaves, birth: birthLeaves } }
		if (record.sequence > 0n && ours && !this.book.has(record.sequence)) {
			const s = { sequence: record.sequence, poolRoot: pool.root, birthRoot, poolLeaves: pool.leaves, birthLeaves }
			this.book.hold(s)
		}
		this.book.setCurrent(record)
	}

	private halt(reason: Halt, fields: Record<string, unknown>): TickResult {
		this.log(reason, fields)
		return { post: false, reason }
	}
}
