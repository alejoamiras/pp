import {
	aspLeaf,
	BN254_P,
	buildLeanImt,
	type LabelPath,
	type LeanImt,
	MAX_OBSERVATION_LAG,
	MAX_SUBTREE_DEPTH,
	registryPath,
	registryRoot,
	SPEND_WINDOW,
} from "@pp/bridge-spec"

/** The pool list behind one registry record. Leaves are tree leaves, `hash_1(label)`, in the ASP's order. */
export type AspSnapshot = { sequence: bigint; poolRoot: bigint; poolLeaves: bigint[] }

/**
 * The registry's `RootRecord`, field for field, then the pool list's length posted with it (`get_sizes`).
 * `root` is `registryRoot(poolRoot)`, or 0 with nothing posted. A checked spend proves against `root` or
 * `priorRoot`, the replaced record's root while every label of it is still listed; 0 once retired.
 */
export type RootRecord = {
	sequence: bigint
	poolRoot: bigint
	l1Block: bigint
	rootTime: bigint
	root: bigint
	priorRoot: bigint
	poolSize: bigint
}

/**
 * One snapshot cannot tell a never-approved label from a removed one, so both are `ABSENT`: not in the
 * list the record commits to, by root and length. The length is the one the poster saw.
 */
export type LabelState = "ACTIVE" | "ABSENT" | "STALE_ROOT"

// The lag and the spend window are bridge-spec's mirrors of `asp_registry/src/label_check.nr`.
export { MAX_OBSERVATION_LAG, SPEND_WINDOW }
/** Leaves in the pool list, the registry's `MAX_LIST_SIZE`. */
export const MAX_LEAVES = 2 ** MAX_SUBTREE_DEPTH

export type SnapshotErrorCode = "Malformed" | "OutOfRange" | "TooManyLeaves" | "RootMismatch" | "SizeMismatch"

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

/** Every check of `verifySnapshot` but the root; builds no tree. */
export function checkSnapshotFields(s: AspSnapshot): void {
	if (s.sequence < 1n || s.sequence >= U64_LIMIT) throw new SnapshotError("OutOfRange", "sequence")
	checkLeaves(s.poolLeaves, "poolLeaves")
}

/**
 * Throws a `SnapshotError` unless the root is the LeanIMT root of the leaves (0 for an empty list), every leaf
 * is in [1, p) and there are at most `MAX_LEAVES`.
 */
export function verifySnapshot(s: AspSnapshot): void {
	checkSnapshotFields(s)
	verifiedTree(s)
}

/** A root does not fix its list's length (a list collapsed into inner nodes keeps it), so the list must have the record's length. */
export function assertSizes(r: RootRecord, s: AspSnapshot): void {
	if (BigInt(s.poolLeaves.length) !== r.poolSize) throw new SnapshotError("SizeMismatch", "poolLeaves")
}

/** `s`'s tree, checked against its root; `null` for an empty list with root 0. Throws `SnapshotError("RootMismatch")`. */
export function verifiedTree(s: Pick<AspSnapshot, "poolRoot" | "poolLeaves">): LeanImt | null {
	if (s.poolRoot === 0n) {
		if (s.poolLeaves.length > 0) throw new SnapshotError("RootMismatch", "poolRoot")
		return null
	}
	const tree = buildLeanImt(s.poolLeaves)
	if (tree.root !== s.poolRoot) throw new SnapshotError("RootMismatch", "poolRoot")
	return tree
}

/**
 * The label's path to the registry root over the pool list, or `null` when its leaf is not in it. `tree` returns the
 * list's tree checked against its root, or throws, and is asked for before the leaf is looked up, so the check never
 * depends on the label. The leaf is found by value, since a revocation shifts every later leaf.
 */
export function lookupPath(s: AspSnapshot, label: bigint, tree: (s: AspSnapshot) => LeanImt | null): LabelPath | null {
	const built = tree(s)
	const index = s.poolLeaves.indexOf(aspLeaf(label))
	// A list holding the leaf is not empty, so `tree` returned its tree.
	return index < 0 ? null : registryPath((built as LeanImt).path(index))
}

/**
 * The label's path to the registry root (`lookupPath`), building the tree on every call. Throws
 * `SnapshotError("RootMismatch")` when the list does not rebuild to its root.
 */
export function pathFor(s: AspSnapshot, label: bigint): LabelPath | null {
	return lookupPath(s, label, verifiedTree)
}

/**
 * `check_label`'s root rule: whether a path to `root` proves under `r`, the record at the proof's anchor.
 * No record ages out; a root stops proving only once a later post retires it. A cleared record proves
 * nothing, whatever its prior says, as `check_label` refuses one with "root unset".
 */
export function provesAgainst(r: Pick<RootRecord, "root" | "priorRoot">, root: bigint): boolean {
	return r.root !== 0n && root !== 0n && (root === r.root || root === r.priorRoot)
}

/**
 * Throws `SnapshotError("RootMismatch")` unless `r.root` is the root the registry stores for its pool root:
 * 0 for a reset, which also clears the prior root, else `registryRoot(poolRoot)`. A path is built to that
 * root, and a proof checks it against `r.root`, so a record that disagrees would read `ACTIVE` for a path no
 * proof accepts.
 */
export function assertRecordRoot(r: Pick<RootRecord, "root" | "poolRoot" | "priorRoot">): void {
	if (r.poolRoot === 0n && r.priorRoot !== 0n) throw new SnapshotError("RootMismatch", "priorRoot")
	if (r.root !== (r.poolRoot === 0n ? 0n : registryRoot(r.poolRoot))) throw new SnapshotError("RootMismatch", "root")
}

/**
 * Mirrors `check_label` against `r.root`: `r` is the record the proof's path is built for, and `STALE_ROOT`
 * means `s` holds another list. Roots are compared, not `sequence`: a re-post of the same list keeps every
 * path. Throws `SnapshotError("SizeMismatch")` for a list whose length is not the record's,
 * `assertRecordRoot`'s `RootMismatch`, and `pathFor`'s.
 */
export function labelState(r: RootRecord, s: AspSnapshot, label: bigint): LabelState {
	assertRecordRoot(r)
	if (s.poolRoot !== r.poolRoot) return "STALE_ROOT"
	assertSizes(r, s)
	if (r.root === 0n) return "ABSENT"
	return pathFor(s, label) === null ? "ABSENT" : "ACTIVE"
}
