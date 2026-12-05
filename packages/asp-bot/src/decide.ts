import { type Hex, MAX_LEAVES, MAX_OBSERVATION_LAG, type RootRecord } from "@pp/label-paths"

/**
 * The largest `listCadenceSec`, an operator bound on how long an addition, or a change over lists this process does
 * not know, may wait to post. A known removal never waits.
 */
export const MAX_LIST_CADENCE_SEC = 900

const U64_LIMIT = 2n ** 64n

/**
 * How far the posted block may run past the one that carried the pinned Aztec block's checkpoint. Selection
 * never returns a block above that one, so only a block matched on an earlier tick comes past it, once that
 * ceiling moves back: an Aztec rewind, or a node behind the one read before. A post past the next honest block
 * holds later posts back until the chain passes it (`record_ahead`): 32 blocks bound that wait to 32 Sepolia
 * blocks, at least 384 s and longer by any missed slot.
 */
export const L1_CEILING_MARGIN = 32n

/** An Ethereum block header, as selected for a post. */
export type L1Block = { number: bigint; hash: Hex; timestamp: bigint }

export type DecideInput = {
	/** The registry's record at the pinned Aztec block. */
	record: RootRecord
	/** That Aztec block's timestamp, `A`. */
	aztecTime: bigint
	e: L1Block
	/** The Ethereum block that carried the pinned Aztec block's checkpoint, by the Aztec node's own view. */
	l1Ceiling: bigint
	/** `latestASPRoot()` at `e`. */
	poolRoot: bigint
	birthRoot: bigint
	/** The lengths of the lists behind `poolRoot` and `birthRoot`. */
	poolSize: bigint
	birthSize: bigint
	/** The read time `A` of this process's last landed post that changed a list; `null` before its first. */
	lastChangeReadTime: bigint | null
	/** The least Aztec chain time between two list-changing posts; 0 posts each change at once. */
	listCadenceSec: bigint
	/** Whether the lists to post drop a leaf from a list the record holds; such a change posts at once, cadence or not. */
	removes: boolean
	/** The record's root when the lists to post are known to hold every leaf of the record's, else 0 (`post_root`'s `keep_prior`). */
	keepPrior: bigint
	postNow: boolean
	inclusionMarginSec: bigint
	/** Wall time since the tick read `aztecTime`, rounded up; the post lands that much later. Default 0. */
	tickElapsedSec?: bigint
}

/**
 * Whether a post read at `aztecTime`, sent `elapsedSec` later and included within `inclusionMarginSec`, would
 * carry a `rootTime` older than the registry accepts at inclusion.
 */
export const lagged = (aztecTime: bigint, elapsedSec: bigint, inclusionMarginSec: bigint, rootTime: bigint): boolean =>
	aztecTime + elapsedSec + inclusionMarginSec - rootTime > MAX_OBSERVATION_LAG

export type PostArgs = {
	sequence: bigint
	poolRoot: bigint
	birthRoot: bigint
	l1Block: bigint
	rootTime: bigint
	poolSize: bigint
	birthSize: bigint
	keepPrior: bigint
}

export type SkipReason =
	| "unchanged"
	| "list_held"
	| "no_newer_block"
	| "zero_pool_root"
	| "record_ahead"
	| "l1_block_ahead"
	| "root_time_regressed"
	| "new_time_on_same_block"
	| "root_time_in_future"
	| "lag"
	| "sequence_overflow"
	| "zero_pool_size"
	| "birth_size_disagrees"
	| "size_too_large"

export type Decision = { post: true; args: PostArgs } | { post: false; reason: SkipReason }

const skip = (reason: SkipReason): Decision => ({ post: false, reason })

/** Whether a list change may post at `aztecTime`, an Aztec block time read at a tick's pin like `lastChangeReadTime`. */
export function changeDue(aztecTime: bigint, lastChangeReadTime: bigint | null, listCadenceSec: bigint): boolean {
	return listCadenceSec === 0n || lastChangeReadTime === null || aztecTime - lastChangeReadTime >= listCadenceSec
}

/** Whether to post, by the roots and by chain time; never by wall time, which a frozen local chain ignores. */
function wanted(i: DecideInput): Decision | null {
	if (i.poolRoot !== i.record.poolRoot || i.birthRoot !== i.record.birthRoot) {
		// Every change moves the root a client's path proves against, so changes are batched.
		// A cleared record serves no list, so its first post has no path to protect. A removal is a revocation:
		// held, the dropped label would stay spendable for up to the cadence longer.
		if (i.postNow || i.record.poolRoot === 0n || i.removes) return null
		return changeDue(i.aztecTime, i.lastChangeReadTime, i.listCadenceSec) ? null : skip("list_held")
	}
	// No record ages out, so unchanged roots post only when asked, and only at a newer block.
	if (!i.postNow) return skip("unchanged")
	return i.e.number > i.record.l1Block ? null : skip("no_newer_block")
}

/**
 * The registry's `post_root` assertions (`asp_registry/src/main.nr`), checked against the record as read and an
 * inclusion `inclusionMarginSec` after it; a competing post or a slower inclusion can still revert one.
 */
function refused(i: DecideInput): SkipReason | null {
	const { record: r, e } = i
	if (r.sequence + 1n >= U64_LIMIT) return "sequence_overflow"
	if (i.poolRoot === 0n) return "zero_pool_root"
	if (e.number < r.l1Block) return "record_ahead"
	if (e.timestamp < r.rootTime) return "root_time_regressed"
	if (e.number === r.l1Block && e.timestamp !== r.rootTime) return "new_time_on_same_block"
	if (e.timestamp > i.aztecTime) return "root_time_in_future"
	// The inclusion block's time, not the read's, is what the contract checks.
	if (lagged(i.aztecTime, i.tickElapsedSec ?? 0n, i.inclusionMarginSec, e.timestamp)) return "lag"
	if (i.poolSize === 0n) return "zero_pool_size"
	if ((i.birthSize === 0n) !== (i.birthRoot === 0n)) return "birth_size_disagrees"
	if (i.poolSize > BigInt(MAX_LEAVES) || i.birthSize > BigInt(MAX_LEAVES)) return "size_too_large"
	return null
}

export function decide(i: DecideInput): Decision {
	// Before the cadence, so a change is never held at a block past the bound, as a block matched before a rewind.
	if (i.e.number > i.l1Ceiling + L1_CEILING_MARGIN) return skip("l1_block_ahead")
	const no = wanted(i)
	if (no) return no
	const reason = refused(i)
	if (reason) return skip(reason)
	return {
		post: true,
		args: {
			sequence: i.record.sequence + 1n,
			poolRoot: i.poolRoot,
			birthRoot: i.birthRoot,
			l1Block: i.e.number,
			rootTime: i.e.timestamp,
			poolSize: i.poolSize,
			birthSize: i.birthSize,
			keepPrior: i.keepPrior,
		},
	}
}
