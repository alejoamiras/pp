import { combineRoots } from "@pp/bridge-spec"
import type { RootRecord } from "../data/stack-types"

/** `r` with the root the registry would hold for its two lists: 0 for a reset, else their hash. Any `root` given is replaced. */
export const withRoot = (r: Omit<RootRecord, "root"> & { root?: bigint }): RootRecord => ({
	...r,
	root: r.poolRoot === 0n ? 0n : combineRoots(r.poolRoot, r.birthRoot),
})
