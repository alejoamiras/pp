import { type RootRecord, registryRoot } from "@pp/label-paths"
import type { PostArgs } from "../src/decide"

/** The record cleared, or never posted: every field 0. */
export const EMPTY_RECORD: RootRecord = {
	sequence: 0n,
	poolRoot: 0n,
	l1Block: 0n,
	rootTime: 0n,
	root: 0n,
	priorRoot: 0n,
	poolSize: 0n,
}

/** The record `post_root` stores when `a` lands over `prev`: its prior rule mirrored (`asp_registry/src/main.nr`). */
export function recordAfter(prev: RootRecord, a: PostArgs): RootRecord {
	const { keepPrior, ...fields } = a
	const root = registryRoot(a.poolRoot)
	const kept = keepPrior !== 0n && keepPrior === prev.root && a.poolSize >= prev.poolSize
	const priorRoot = !kept ? 0n : root === prev.root ? prev.priorRoot : prev.root
	return { ...fields, root, priorRoot }
}
