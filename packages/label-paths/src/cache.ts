import { buildLeanImt, type LabelPath, type LeanImt } from "@pp/bridge-spec"
import {
	type AspSnapshot,
	assertRecordRoot,
	assertSizes,
	lookupPath,
	type RootRecord,
	rootFresh,
	SnapshotError,
	type Subtree,
	subtrees,
} from "./snapshot"

/**
 * `ABSENT`: the label is in neither list, each of the record's length and building to its root.
 * `STALE_ROOT` says what to do next. `snapshot`: its roots are not the record's, so fetch the record's
 * own sequence. `age`: the record is too old for a spend, so wait for the next post; a record newer
 * than `nowSec` instead means it was not read at the anchor block.
 */
export type LabelCheck = { state: "ACTIVE"; path: LabelPath } | { state: "ABSENT" } | { state: "STALE_ROOT"; reason: "snapshot" | "age" }

export type LabelPathCacheOptions = {
	/** Runs after each hash of a tree build, with that build's exact total. It must not call `check` or `verify`. */
	onProgress?: (hashed: number, total: number) => void
	/** Verified trees kept; default 2, one per list. Under 2, a check after `verify` builds a tree again. */
	maxTrees?: number
}

type Entry = { leaves: readonly bigint[]; tree: LeanImt }

const sameList = (a: readonly bigint[], b: readonly bigint[]) => a.length === b.length && a.every((x, i) => x === b[i])

/**
 * `s` with lists only the cache holds: `onProgress` runs mid-call, and an edit to the caller's arrays must
 * not split a length, a tree or a lookup from the lists the others read.
 */
const owned = (s: AspSnapshot): AspSnapshot => ({ ...s, poolLeaves: [...s.poolLeaves], birthLeaves: [...s.birthLeaves] })

/**
 * `labelState` plus `pathFor`, answering from the given snapshot alone, with each verified tree kept
 * by root. A root proves a path, not that a list is complete (a collapsed subtree keeps the root), so
 * a kept tree serves only a snapshot whose list is the one it was built from.
 */
export class LabelPathCache {
	private readonly trees = new Map<bigint, Entry>()
	private readonly maxTrees: number

	constructor(private readonly opts: LabelPathCacheOptions = {}) {
		const max = opts.maxTrees === undefined ? 2 : opts.maxTrees
		if (!(Number.isSafeInteger(max) && max >= 1)) throw new RangeError(`maxTrees must be a positive integer: ${max}`)
		this.maxTrees = max
	}

	/**
	 * Same rules as `labelState`; `r` is the record at the anchor block and `nowSec` its time plus the
	 * proving budget. Any answer but `STALE_ROOT` comes only once both lists build to their declared roots:
	 * each is built, or the tree kept for its root is reused while its list is the same. Throws
	 * `SnapshotError("RootMismatch")` when either list does not build to its root, whatever the label;
	 * that list is not kept, and a tree already verified for the root stays.
	 * Throws `SnapshotError("SizeMismatch")`, before any tree is built, when either list's length is not the
	 * record's, and `assertRecordRoot`'s `RootMismatch` first of all.
	 */
	check(r: RootRecord, s: AspSnapshot, label: bigint, nowSec: bigint): LabelCheck {
		assertRecordRoot(r)
		this.keepOnly(r)
		if (s.poolRoot !== r.poolRoot || s.birthRoot !== r.birthRoot) return { state: "STALE_ROOT", reason: "snapshot" }
		if (!rootFresh(r, nowSec)) return { state: "STALE_ROOT", reason: "age" }
		assertSizes(r, s)
		// Nothing runs between the length check and the copy, so the copy has the lengths just checked.
		const own = owned(s)
		const path = lookupPath(own, label, (t) => this.tree(t))
		return path === null ? { state: "ABSENT" } : { state: "ACTIVE", path }
	}

	/**
	 * Builds, or reuses while its list is the same, each of `s`'s lists' trees, and drops every tree kept
	 * for another root, so a later `check` of any label under `s`'s roots builds no tree while both stay
	 * kept (the default `maxTrees`). Compare `s`'s declared roots and lengths with the record's first.
	 * Throws `SnapshotError("RootMismatch")` for a list that does not build to its declared root.
	 */
	verify(s: AspSnapshot): void {
		const own = owned(s)
		this.keepOnly(own)
		for (const t of subtrees(own)) this.tree(t)
	}

	/** Drops every tree but these roots' before any build, so a list that moved never evicts the unchanged one's. */
	private keepOnly({ poolRoot, birthRoot }: Pick<AspSnapshot, "poolRoot" | "birthRoot">): void {
		for (const root of this.trees.keys()) if (root !== poolRoot && root !== birthRoot) this.trees.delete(root)
	}

	private tree(t: Subtree): LeanImt | null {
		if (t.root === 0n) {
			if (t.leaves.length > 0) throw new SnapshotError("RootMismatch", t.field)
			return null
		}
		const cached = this.trees.get(t.root)
		return (cached && sameList(cached.leaves, t.leaves) ? cached : this.build(t)).tree
	}

	private build(t: Subtree): Entry {
		const { onProgress } = this.opts
		const tree = buildLeanImt(t.leaves, onProgress ? { onProgress } : {})
		if (tree.root !== t.root) throw new SnapshotError("RootMismatch", t.field)
		this.trees.delete(t.root)
		for (const old of this.trees.keys()) if (this.trees.size >= this.maxTrees) this.trees.delete(old)
		const entry = { leaves: t.leaves, tree }
		this.trees.set(t.root, entry)
		return entry
	}
}
