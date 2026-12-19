import { LeanIMT } from "@zk-kit/lean-imt"
import { assertRange, BN254_P, SpecRangeError } from "./fields"
import { circomPoseidon2 } from "./hash"
import { type LabelPath, MAX_DEPTH, MAX_SUBTREE_DEPTH } from "./lean-imt-path"

export {
	assertLeanImtMember,
	assertLeanImtMemberOf,
	BIRTH_SIDE,
	combinedPath,
	combineRoots,
	leanImtRoot,
	MAX_DEPTH,
	MAX_SUBTREE_DEPTH,
	POOL_SIDE,
} from "./lean-imt-path"
export type { LabelPath, Side } from "./lean-imt-path"

export type LeanImt = { root: bigint; size: number; path(leafIndex: number): LabelPath }

/** `onProgress` runs after each hash of the build, with the exact total the build makes. */
export type BuildLeanImtOptions = { onProgress?: (hashed: number, total: number) => void }

/**
 * One subtree: up to 2^18 leaves (past that an old leaf can need depth 19, which leaves no level for
 * the join), each in [1, p): zk-kit's `insertMany` treats a zero right child as absent, so a zero
 * leaf could yield a root no path reproduces. Empty → root 0. The leaves are copied, so later edits
 * to the array change nothing. Paths are padded to `MAX_DEPTH` siblings.
 */
export function buildLeanImt(leaves: readonly bigint[], opts: BuildLeanImtOptions = {}): LeanImt {
	if (leaves.length > 2 ** MAX_SUBTREE_DEPTH) throw new SpecRangeError("TreeTooLarge", "leaves", String(leaves.length))
	const all = [...leaves]
	for (const [i, leaf] of all.entries()) assertRange(leaf, 1n, BN254_P - 1n, "FieldOutOfRange", `leaves[${i}]`)
	const size = all.length
	const { onProgress } = opts
	// Each hash merges two nodes into one, so n leaves take n - 1 hashes, promotions or not.
	const total = Math.max(0, size - 1)
	let hashed = 0
	const hash = onProgress
		? (a: bigint, b: bigint) => {
				const h = circomPoseidon2(a, b)
				onProgress(++hashed, total)
				return h
			}
		: circomPoseidon2
	const tree = new LeanIMT<bigint>(hash)
	if (size > 0) tree.insertMany(all)
	return {
		root: size === 0 ? 0n : tree.root,
		size,
		path(leafIndex: number): LabelPath {
			if (size === 0) throw new SpecRangeError("EmptyTree", "leaves")
			if (!Number.isInteger(leafIndex) || leafIndex < 0 || leafIndex >= size) {
				throw new SpecRangeError("IndexOutOfRange", "leafIndex", String(leafIndex))
			}
			const proof = tree.generateProof(leafIndex)
			return {
				index: proof.index,
				depth: proof.siblings.length,
				siblings: [...proof.siblings, ...Array<bigint>(MAX_DEPTH - proof.siblings.length).fill(0n)],
			}
		},
	}
}
