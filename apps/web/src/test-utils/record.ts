import { registryRoot } from "@pp/bridge-spec"
import type { RootRecord } from "../data/stack-types"

/**
 * `r` with the root the registry would hold for its pool root: 0 for a reset, else `registryRoot`. Any `root` given is
 * replaced. The prior root is 0 unless given, and always 0 for a reset.
 */
export const withRoot = (r: Omit<RootRecord, "root" | "priorRoot"> & { root?: bigint; priorRoot?: bigint }): RootRecord => ({
	...r,
	root: r.poolRoot === 0n ? 0n : registryRoot(r.poolRoot),
	priorRoot: r.poolRoot === 0n ? 0n : (r.priorRoot ?? 0n),
})
