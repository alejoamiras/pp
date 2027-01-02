import { buildLeanImt, type LabelPath, type LeanImt } from "@pp/bridge-spec"
import { type AspSnapshot, assertRecordRoot, assertSizes, lookupPath, type RootRecord, SnapshotError } from "./snapshot"

/**
 * `ABSENT`: the label is not in the list, of the record's length and building to its root.
 * `STALE_ROOT`: the snapshot's root is not the record's, so fetch the record's own sequence.
 */
export type LabelCheck = { state: "ACTIVE"; path: LabelPath } | { state: "ABSENT" } | { state: "STALE_ROOT" }

export type LabelPathCacheOptions = {
	/** Runs after each hash of a tree build, with that build's exact total. It must not call `check` or `verify`. */
	onProgress?: (hashed: number, total: number) => void
}

type Entry = { leaves: readonly bigint[]; tree: LeanImt }

const sameList = (a: readonly bigint[], b: readonly bigint[]) => a.length === b.length && a.every((x, i) => x === b[i])

/**
 * `s` with a list only the cache holds: `onProgress` runs mid-call, and an edit to the caller's array must
 * not split a length, a tree or a lookup from the list the others read.
 */
const owned = (s: AspSnapshot): AspSnapshot => ({ ...s, poolLeaves: [...s.poolLeaves] })

/**
 * `labelState` plus `pathFor`, answering from the given snapshot alone, with the last verified tree kept by
 * its root. A root proves a path, not that a list is complete (a collapsed subtree keeps the root), so the
 * kept tree serves only a snapshot whose list is the one it was built from.
 */
export class LabelPathCache {
	private kept: (Entry & { root: bigint }) | undefined

	constructor(private readonly opts: LabelPathCacheOptions = {}) {}

	/**
	 * Same rules as `labelState`; `r` is the record the path is built for. Any answer but `STALE_ROOT` comes
	 * only once the list builds to its declared root: it is built, or the tree kept for its root is reused
	 * while its list is the same. Throws `SnapshotError("RootMismatch")` when the list does not build to its
	 * root, whatever the label; that list is not kept, and a tree already verified for the root stays.
	 * Throws `SnapshotError("SizeMismatch")`, before any tree is built, when the list's length is not the
	 * record's, and `assertRecordRoot`'s `RootMismatch` first of all.
	 */
	check(r: RootRecord, s: AspSnapshot, label: bigint): LabelCheck {
		assertRecordRoot(r)
		this.keepOnly(r.poolRoot)
		if (s.poolRoot !== r.poolRoot) return { state: "STALE_ROOT" }
		assertSizes(r, s)
		// Nothing runs between the length check and the copy, so the copy has the length just checked.
		const own = owned(s)
		const path = lookupPath(own, label, (t) => this.tree(t))
		return path === null ? { state: "ABSENT" } : { state: "ACTIVE", path }
	}

	/**
	 * Builds, or reuses while its list is the same, `s`'s tree, and drops a tree kept for another root,
	 * so a later `check` of any label under `s`'s root builds no tree while it stays kept. Compare `s`'s
	 * declared root and length with the record's first. Throws `SnapshotError("RootMismatch")` for a list
	 * that does not build to its declared root.
	 */
	verify(s: AspSnapshot): void {
		const own = owned(s)
		this.keepOnly(own.poolRoot)
		this.tree(own)
	}

	/** Drops a tree kept for another root before any build. */
	private keepOnly(poolRoot: bigint): void {
		if (this.kept?.root !== poolRoot) this.kept = undefined
	}

	private tree(s: AspSnapshot): LeanImt | null {
		if (s.poolRoot === 0n) {
			if (s.poolLeaves.length > 0) throw new SnapshotError("RootMismatch", "poolRoot")
			return null
		}
		const cached = this.kept
		return (cached?.root === s.poolRoot && sameList(cached.leaves, s.poolLeaves) ? cached : this.build(s)).tree
	}

	private build(s: AspSnapshot): Entry {
		const { onProgress } = this.opts
		const tree = buildLeanImt(s.poolLeaves, onProgress ? { onProgress } : {})
		if (tree.root !== s.poolRoot) throw new SnapshotError("RootMismatch", "poolRoot")
		this.kept = { root: s.poolRoot, leaves: s.poolLeaves, tree }
		return this.kept
	}
}
