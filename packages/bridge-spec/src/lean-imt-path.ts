import { assertField, SpecRangeError } from "./fields"
import { circomPoseidon2 } from "./hash"

// Verification only: no tree builder, so a verifier that loads this file loads no tree library.

/** The deepest path inside one subtree; each list holds at most `2^MAX_SUBTREE_DEPTH` leaves. */
export const MAX_SUBTREE_DEPTH = 18
/** The deepest path the circuit takes: a subtree path plus the level that joins the two subtrees. */
export const MAX_DEPTH = MAX_SUBTREE_DEPTH + 1

/** The registry's root hashes the pool subtree on the left and the birth subtree on the right. */
export const POOL_SIDE = 0
export const BIRTH_SIDE = 1
export type Side = typeof POOL_SIDE | typeof BIRTH_SIDE

/**
 * A membership path in `@zk-kit/lean-imt`'s proof format, field names as Noir's `pp_hash::LabelPath`:
 * `depth` counts siblings (a lone left child is promoted unhashed, so it is not the tree height),
 * bit `i` of `index` is 1 when the node is the right child at level `i`, and siblings past `depth` are 0.
 */
export type LabelPath = { index: number; depth: number; siblings: readonly bigint[] }

function checkPath(path: LabelPath): void {
	if (!Number.isInteger(path.depth) || path.depth < 0 || path.depth > MAX_DEPTH) {
		throw new SpecRangeError("DepthOutOfRange", "depth", String(path.depth))
	}
	if (!Number.isInteger(path.index) || path.index < 0 || path.index >= 2 ** path.depth) {
		throw new SpecRangeError("IndexOutOfRange", "index", String(path.index))
	}
	if (path.siblings.length !== MAX_DEPTH) throw new SpecRangeError("SiblingOutOfRange", "siblings.length", String(path.siblings.length))
	// By index, not forEach: forEach skips the holes of a sparse array.
	for (let i = 0; i < MAX_DEPTH; i++) {
		const s = assertField(path.siblings[i] as bigint, `siblings[${i}]`)
		if (i >= path.depth && s !== 0n) throw new SpecRangeError("SiblingOutOfRange", `siblings[${i}]`, String(s))
	}
}

/** The root a path implies for `leaf`; the same rejections, in the same order, as Noir's `lean_imt_root`. */
export function leanImtRoot(leaf: bigint, path: LabelPath): bigint {
	checkPath(path)
	let node = assertField(leaf, "leaf")
	for (let i = 0; i < path.depth; i++) {
		const sibling = path.siblings[i] as bigint
		node = (path.index >> i) & 1 ? circomPoseidon2(sibling, node) : circomPoseidon2(node, sibling)
	}
	return node
}

/**
 * The registry's root over the pool's and the birth list's roots, as `post_root` stores it.
 *
 * @throws SpecRangeError `FieldOutOfRange` for either root outside [0, p); `ZeroRoot` for `pool = 0`,
 *   which no posted record holds (`birth = 0` is an empty birth list)
 */
export function combineRoots(pool: bigint, birth: bigint): bigint {
	if (assertField(pool, "pool") === 0n) throw new SpecRangeError("ZeroRoot", "pool")
	return circomPoseidon2(pool, assertField(birth, "birth"))
}

/**
 * `sub`, a path inside one subtree, extended by the level that joins the two: the sibling is the
 * other subtree's root and the direction bit is `side`, so the result proves membership in
 * `combineRoots(pool, birth)`.
 *
 * @throws SpecRangeError `SideOutOfRange` for a side that is neither; `DepthOutOfRange` for a `sub`
 *   deeper than `MAX_SUBTREE_DEPTH`, and `leanImtRoot`'s other path rejections for a malformed one;
 *   `FieldOutOfRange` for `other` outside [0, p); `ZeroRoot` for a birth-side label whose `other`, the
 *   pool root, is 0
 */
export function combinedPath(sub: LabelPath, side: Side, other: bigint): LabelPath {
	if (side !== POOL_SIDE && side !== BIRTH_SIDE) throw new SpecRangeError("SideOutOfRange", "side", String(side))
	if (!Number.isInteger(sub.depth) || sub.depth < 0 || sub.depth > MAX_SUBTREE_DEPTH) {
		throw new SpecRangeError("DepthOutOfRange", "depth", String(sub.depth))
	}
	checkPath(sub)
	if (assertField(other, "other") === 0n && side === BIRTH_SIDE) throw new SpecRangeError("ZeroRoot", "other")
	const siblings = [...sub.siblings]
	siblings[sub.depth] = other
	return { index: sub.index + side * 2 ** sub.depth, depth: sub.depth + 1, siblings }
}

/** `leaf` is in the tree with `root`; an empty tree's root (0) admits nothing. */
export function assertLeanImtMember(leaf: bigint, path: LabelPath, root: bigint): void {
	const computed = leanImtRoot(leaf, path)
	if (assertField(root, "root") === 0n) throw new SpecRangeError("ZeroRoot", "root")
	if (computed !== root) throw new SpecRangeError("NotMember", "root", String(root))
}

/**
 * `leaf` is in the tree with `root` or, when `prior` is not 0, the tree with `prior`; returns the one it is in, as
 * Noir's `pp_hash::assert_lean_imt_member_of` does for a checked spend.
 *
 * @throws SpecRangeError `leanImtRoot`'s path rejections; `FieldOutOfRange` for either root outside [0, p); `ZeroRoot`
 *   when the root it falls back to is 0; `NotMember` when the path proves neither
 */
export function assertLeanImtMemberOf(leaf: bigint, path: LabelPath, root: bigint, prior: bigint): bigint {
	const computed = leanImtRoot(leaf, path)
	const fallback = assertField(root, "root")
	const matched = assertField(prior, "prior") !== 0n && computed === prior ? prior : fallback
	if (matched === 0n) throw new SpecRangeError("ZeroRoot", "root")
	if (computed !== matched) throw new SpecRangeError("NotMember", "root", String(matched))
	return matched
}
