import {
	aspLeaf,
	BIRTH_SIDE,
	BN254_P,
	buildLeanImt,
	combinedPath,
	combineRoots,
	type LabelPath,
	type LeanImt,
	MAX_SUBTREE_DEPTH,
	POOL_SIDE,
	type Side,
} from "@pp/bridge-spec"

/** The leaf sets behind one registry record. Leaves are tree leaves, `hash_1(label)`, as the ASP serves them. */
export type AspSnapshot = { sequence: bigint; poolRoot: bigint; birthRoot: bigint; poolLeaves: bigint[]; birthLeaves: bigint[] }

/**
 * The registry's `RootRecord`, field for field, then the list lengths posted with it (`get_sizes`).
 * `root` is the one spends prove against: `combineRoots(poolRoot, birthRoot)`, or 0 with nothing posted.
 */
export type RootRecord = {
	sequence: bigint
	poolRoot: bigint
	birthRoot: bigint
	l1Block: bigint
	rootTime: bigint
	root: bigint
	poolSize: bigint
	birthSize: bigint
}

/**
 * One snapshot cannot tell a never-approved label from a removed one, so both are `ABSENT`: not in the
 * list the record commits to, by root and length. The length is the one the poster saw.
 */
export type LabelState = "ACTIVE" | "ABSENT" | "STALE_ROOT"

// Mirrors of `asp_registry/src/label_check.nr`, pinned to it by a test.
export const MAX_OBSERVATION_LAG = 1800n
export const MAX_ROOT_AGE = 3600n
export const SPEND_WINDOW = 1800n
/** Leaves per list, the registry's `MAX_LIST_SIZE`. */
export const MAX_LEAVES = 2 ** MAX_SUBTREE_DEPTH

export type SnapshotErrorCode = "Malformed" | "OutOfRange" | "TooManyLeaves" | "UnsortedBirthLeaves" | "RootMismatch" | "SizeMismatch"

export class SnapshotError extends Error {
	constructor(
		readonly code: SnapshotErrorCode,
		readonly field: string,
	) {
		super(`${code}: ${field}`)
		this.name = "SnapshotError"
	}
}

const U64_LIMIT = 2n ** 64n

function checkLeaves(leaves: readonly bigint[], field: string): void {
	if (leaves.length > MAX_LEAVES) throw new SnapshotError("TooManyLeaves", field)
	for (const [i, leaf] of leaves.entries()) {
		if (typeof leaf !== "bigint" || leaf <= 0n || leaf >= BN254_P) throw new SnapshotError("OutOfRange", `${field}[${i}]`)
	}
}

/** Every check of `verifySnapshot` but the roots; builds no tree. */
export function checkSnapshotFields(s: AspSnapshot): void {
	if (s.sequence < 1n || s.sequence >= U64_LIMIT) throw new SnapshotError("OutOfRange", "sequence")
	checkLeaves(s.poolLeaves, "poolLeaves")
	checkLeaves(s.birthLeaves, "birthLeaves")
	for (let i = 1; i < s.birthLeaves.length; i++) {
		if ((s.birthLeaves[i - 1] as bigint) >= (s.birthLeaves[i] as bigint))
			throw new SnapshotError("UnsortedBirthLeaves", `birthLeaves[${i}]`)
	}
}

/**
 * Throws a `SnapshotError` unless each root is the LeanIMT root of its leaves (0 for an empty list),
 * every leaf is in [1, p), each list has at most `MAX_LEAVES`, and birth leaves are strictly ascending.
 */
export function verifySnapshot(s: AspSnapshot): void {
	checkSnapshotFields(s)
	if (buildLeanImt(s.poolLeaves).root !== s.poolRoot) throw new SnapshotError("RootMismatch", "poolRoot")
	if (buildLeanImt(s.birthLeaves).root !== s.birthRoot) throw new SnapshotError("RootMismatch", "birthRoot")
}

/**
 * A root does not fix its list's length (a list collapsed into inner nodes keeps it), so each list must
 * have the record's length; both are checked, as both roots are.
 */
export function assertSizes(r: RootRecord, s: AspSnapshot): void {
	if (BigInt(s.poolLeaves.length) !== r.poolSize) throw new SnapshotError("SizeMismatch", "poolLeaves")
	if (BigInt(s.birthLeaves.length) !== r.birthSize) throw new SnapshotError("SizeMismatch", "birthLeaves")
}

/** One list of a snapshot, and the other list's root, which its labels' paths are joined to. */
export type Subtree = { side: Side; leaves: readonly bigint[]; root: bigint; field: "poolRoot" | "birthRoot"; other: bigint }

/** Both lists, in the order a label is looked up: birth, then pool. */
export function subtrees(s: AspSnapshot): readonly Subtree[] {
	return [
		{ side: BIRTH_SIDE, leaves: s.birthLeaves, root: s.birthRoot, field: "birthRoot", other: s.poolRoot },
		{ side: POOL_SIDE, leaves: s.poolLeaves, root: s.poolRoot, field: "poolRoot", other: s.birthRoot },
	]
}

/** `t`'s tree, checked against its root; `null` for an empty list. Throws `SnapshotError("RootMismatch")`. */
export function verifiedTree(t: Subtree): LeanImt | null {
	if (t.root === 0n) {
		if (t.leaves.length > 0) throw new SnapshotError("RootMismatch", t.field)
		return null
	}
	const tree = buildLeanImt(t.leaves)
	if (tree.root !== t.root) throw new SnapshotError("RootMismatch", t.field)
	return tree
}

/**
 * The label's path to the registry root over both lists, or `null` when its leaf is in neither. `tree`
 * returns a list's tree checked against its root, or throws. The leaf is found by value, since a
 * revocation shifts every later leaf; on a hit only that list's tree is asked for, and on a miss every
 * list's is, so a `null` never rests on a list that was not checked against its root.
 */
export function lookupPath(s: AspSnapshot, label: bigint, tree: (t: Subtree) => LeanImt | null): LabelPath | null {
	const leaf = aspLeaf(label)
	const lists = subtrees(s)
	for (const t of lists) {
		const index = t.leaves.indexOf(leaf)
		if (index < 0) continue
		// A non-empty list with a root, or `tree` has thrown.
		const built = tree(t) as LeanImt
		return combinedPath(built.path(index), t.side, t.other)
	}
	for (const t of lists) tree(t)
	return null
}

/**
 * The label's path to the registry root over both lists (`lookupPath`), building each tree it needs.
 * Throws `SnapshotError("RootMismatch")` when a list it builds does not rebuild to its root, and
 * `SpecRangeError("ZeroRoot")` for a birth label beside an empty pool list, which no record holds.
 */
export function pathFor(s: AspSnapshot, label: bigint): LabelPath | null {
	return lookupPath(s, label, verifiedTree)
}

/**
 * `check_label`'s time rule: whether `r`'s root may still be spent against at `nowSec`, with the same
 * anchor time plus proving budget `labelState` takes. Needs no snapshot.
 */
export function rootFresh(r: Pick<RootRecord, "rootTime">, nowSec: bigint): boolean {
	return r.rootTime <= nowSec && r.rootTime + MAX_ROOT_AGE >= nowSec + SPEND_WINDOW
}

/**
 * Throws `SnapshotError("RootMismatch")` unless `r.root` is the root the registry stores for its lists:
 * 0 for a reset, which also clears the birth root, else the hash of both. A path is built to that hash,
 * and a proof checks it against `r.root`, so a record that disagrees would read `ACTIVE` for a path no
 * proof accepts.
 */
export function assertRecordRoot(r: Pick<RootRecord, "root" | "poolRoot" | "birthRoot">): void {
	if (r.poolRoot === 0n && r.birthRoot !== 0n) throw new SnapshotError("RootMismatch", "birthRoot")
	if (r.root !== (r.poolRoot === 0n ? 0n : combineRoots(r.poolRoot, r.birthRoot))) throw new SnapshotError("RootMismatch", "root")
}

/**
 * Mirrors `check_label`. `r` must be the record at the block the proof will anchor to, and `nowSec`
 * that block's timestamp. Roots are compared, not `sequence`: a heartbeat keeps both roots and every path.
 * `ACTIVE` at the exact age limit fails a proof anchored one block later, so pass the anchor time plus
 * the proving budget. A label in either list is `ACTIVE`. Throws `SnapshotError("SizeMismatch")` for a
 * list whose length is not the record's, `assertRecordRoot`'s `RootMismatch`, and `pathFor`'s.
 */
export function labelState(r: RootRecord, s: AspSnapshot, label: bigint, nowSec: bigint): LabelState {
	assertRecordRoot(r)
	if (s.poolRoot !== r.poolRoot || s.birthRoot !== r.birthRoot) return "STALE_ROOT"
	if (!rootFresh(r, nowSec)) return "STALE_ROOT"
	assertSizes(r, s)
	if (r.root === 0n) return "ABSENT"
	return pathFor(s, label) === null ? "ABSENT" : "ACTIVE"
}
