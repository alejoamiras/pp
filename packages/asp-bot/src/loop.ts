import { buildLeanImt } from "@pp/bridge-spec"
import type { Hex, RootRecord } from "@pp/label-paths"
import { type Decision, decide, type L1Block, type PostArgs } from "./decide"
import type { SnapshotBook } from "./server"

/** The `checkpointed` Aztec block a tick pins: every registry read in the tick is at its hash. */
export type AztecTip = { number: number; hash: Hex; time: bigint }

/** What a tick reads and does; the live adapters wrap viem, the Aztec node, the ASP API and the wallet. */
export interface Ports {
	tip(): Promise<AztecTip>
	record(at: Hex): Promise<RootRecord>
	/** The registry's poster at `at`, as a field. */
	poster(at: Hex): Promise<bigint>
	selectL1(aztecTime: bigint): Promise<L1Block | null>
	/** `latestASPRoot()` at `e`; `null` while the association set is empty. */
	aspRootAt(e: L1Block): Promise<bigint | null>
	/** The root the ASP API claims for the set it serves now. */
	aspRoot(): Promise<bigint>
	/** The ASP API's current leaves, in its order. */
	aspLeaves(): Promise<bigint[]>
	/** Approved birth leaves as of `tip`; empty until births are wired. */
	birthLeaves(tip: AztecTip): Promise<bigint[]>
	/** Sends `post_root` and resolves once it is checkpointed, with its block's time. */
	post(args: PostArgs): Promise<{ inclusionTime: bigint }>
	log(event: string, fields?: Record<string, unknown>): void
}

type Halt = "not_poster" | "no_l1_block" | "empty_set" | "asp_root_mismatch" | "size_mismatch"
/** `asp_deferred`: the ASP API is needed but its request floor has not passed; not logged, since it repeats every tick. */
export type TickResult = Decision | { post: false; reason: Halt | "asp_deferred" | "error" }

type Pool = { root: bigint; leaves: bigint[] }

const ascending = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0)

const ROOT_MISMATCH = {
	why: "the ASP's leaves do not hash to the selected Ethereum block's root; around an update either side can lead",
	next: "nothing is posted and /latest keeps a snapshot this process holds; the bot asks the API's root again on a later tick, no sooner than its request floor, and downloads the leaves only when that root is not the one of the set it holds; if this persists, compare the API's leaves with the registry's root",
}

const SIZE_MISMATCH = {
	why: "a posted root now comes with a list of another length; one root has one honest list, so one of the two is collapsed",
	next: "the bot downloads the feed again on a later tick, no sooner than its request floor, and the halt clears once the lengths agree; otherwise compare both lists with the ASP's published list: if the feed is wrong, fix it; if the posted length is wrong, fix the feed first, then the admin calls set_poster, which clears the record, and the bot posts again",
}

function sizeMismatch(record: RootRecord, pool: Pool, birthLeaves: bigint[], birthRoot: bigint): Record<string, unknown> | null {
	const lists = [
		{ list: "pool", root: pool.root, posted: record.poolRoot, postedSize: record.poolSize, size: pool.leaves.length },
		{ list: "birth", root: birthRoot, posted: record.birthRoot, postedSize: record.birthSize, size: birthLeaves.length },
	]
	for (const { list, root, posted, postedSize, size } of lists) {
		if (posted !== 0n && posted === root && postedSize !== BigInt(size)) return { list, root, postedSize, size, ...SIZE_MISMATCH }
	}
	return null
}

/** The poster's state lives in memory only: a restart rebuilds it from the chain and the ASP. */
export class Poster {
	/** The set last found to be the API's current one while it built the selected block's root. */
	private pool: Pool | null = null
	/** The set the API served at the last download, matched or not; kept while the API's root stays its root. */
	private held: Pool | null = null
	private lastReadTime: bigint | null = null
	private lastAsk = Number.NEGATIVE_INFINITY
	/** The sequence of the cleared record last read, or `null` when it was not cleared. */
	private resetAt: bigint | null = null

	/**
	 * `aspFloorMs` (default 0) is the least time between two attempts at the ASP API, counted from the start
	 * of each. An attempt asks the API's root, and downloads the leaves in the same attempt only when that
	 * root is not the held set's. `now` (default `performance.now()`) must be monotonic.
	 */
	constructor(
		private readonly ports: Ports,
		private readonly book: SnapshotBook,
		private readonly opts: { self: bigint; inclusionMarginSec: bigint; aspFloorMs?: number; now?: () => number },
	) {}

	/** One tick; the caller never runs two at once. A failed read or send is one log line and a skipped tick. */
	async tick(postNow = false): Promise<TickResult> {
		try {
			return await this.run(postNow)
		} catch (e) {
			this.ports.log("tick_failed", { error: e instanceof Error ? e.message : String(e) })
			return { post: false, reason: "error" }
		}
	}

	private async run(postNow: boolean): Promise<TickResult> {
		const p = this.ports
		const tip = await p.tip()
		const record = await p.record(tip.hash)
		// `set_poster` clears at a sequence of its own, so a cleared sequence names one reset: a list cached
		// before it is dropped once, and one fetched since is reused while the chain's root stays the same.
		// A second reset drops that list too.
		const resetAt = record.poolRoot === 0n ? record.sequence : null
		if (resetAt !== null && resetAt !== this.resetAt) this.drop()
		this.resetAt = resetAt
		// Before any other read can fail: after `set_poster` clears the roots, `/latest` must stop serving.
		this.book.setCurrent(record)
		this.book.prune(tip.time, record.sequence)
		const poster = await p.poster(tip.hash)
		if (poster !== this.opts.self) return this.halt("not_poster", { poster: `0x${poster.toString(16)}` })
		const e = await p.selectL1(tip.time)
		if (!e) return this.halt("no_l1_block", { aztecTime: tip.time })
		const root = await p.aspRootAt(e)
		if (root === null) return this.halt("empty_set", { l1Block: e.number })
		const pool = await this.poolFor(root)
		if (pool === "deferred") return { post: false, reason: "asp_deferred" }
		if (!pool) return { post: false, reason: "asp_root_mismatch" }
		const birthLeaves = (await p.birthLeaves(tip)).sort(ascending)
		const birthRoot = buildLeanImt(birthLeaves).root
		// The feed must not replace a length the record already holds for its root.
		const mismatch = sizeMismatch(record, pool, birthLeaves, birthRoot)
		if (mismatch) {
			// The cached list builds to the root, which the API still claims, so only a forced download can
			// bring back the honest one.
			this.drop()
			return this.halt("size_mismatch", mismatch)
		}
		this.holdCurrent(record, pool, birthLeaves, birthRoot)

		const d = decide({
			record,
			aztecTime: tip.time,
			e,
			poolRoot: root,
			birthRoot,
			poolSize: BigInt(pool.leaves.length),
			birthSize: BigInt(birthLeaves.length),
			lastReadTime: this.lastReadTime,
			postNow,
			inclusionMarginSec: this.opts.inclusionMarginSec,
		})
		if (!d.post) {
			if (d.reason !== "unchanged") p.log(d.reason, { sequence: record.sequence, l1Block: e.number })
			return d
		}
		// Held first: the record names the sequence once the post is proposed, before `post` resolves at the checkpoint.
		this.book.hold({ sequence: d.args.sequence, poolRoot: root, birthRoot, poolLeaves: pool.leaves, birthLeaves }, d.args.rootTime)
		const { inclusionTime } = await p.post(d.args)
		this.book.setCurrent(d.args)
		this.lastReadTime = tip.time
		p.log("posted", { ...d.args, readTime: tip.time, inclusionTime, age: inclusionTime - d.args.rootTime })
		return d
	}

	/**
	 * A matched root reuses its leaves without asking the API. Any other root takes one attempt: the API's
	 * root, then the leaves only when that root is not the held set's. A set is used only when it is the
	 * API's current one in this attempt: just downloaded, or still what the API's root names.
	 */
	private async poolFor(root: bigint): Promise<Pool | "deferred" | null> {
		if (this.pool?.root === root) return this.pool
		const now = this.opts.now ? this.opts.now() : performance.now()
		if (now - this.lastAsk < (this.opts.aspFloorMs ?? 0)) return "deferred"
		// Before the request: an attempt that fails or times out uses the allowance too.
		this.lastAsk = now
		const apiRoot = await this.ports.aspRoot()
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
		return held
	}

	private drop(): void {
		this.pool = null
		this.held = null
	}

	/** Serves the current record when its roots and lengths are the lists this process holds, as after a restart. */
	private holdCurrent(record: RootRecord, pool: Pool, birthLeaves: bigint[], birthRoot: bigint): void {
		const ours =
			record.poolRoot === pool.root &&
			record.birthRoot === birthRoot &&
			record.poolSize === BigInt(pool.leaves.length) &&
			record.birthSize === BigInt(birthLeaves.length)
		if (record.sequence > 0n && ours && !this.book.has(record.sequence)) {
			const s = { sequence: record.sequence, poolRoot: pool.root, birthRoot, poolLeaves: pool.leaves, birthLeaves }
			this.book.hold(s, record.rootTime)
		}
		this.book.setCurrent(record)
	}

	private halt(reason: Halt, fields: Record<string, unknown>): TickResult {
		this.ports.log(reason, fields)
		return { post: false, reason }
	}
}
