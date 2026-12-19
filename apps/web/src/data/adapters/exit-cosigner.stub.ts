/** What every build whose target is not the local stack bundles: no cosigner, so no exit settles. */
import type { ExitCosigner, StackManifest } from "@pp/bridge-core"

export function exitCosigner(_m: Pick<StackManifest, "chainId" | "l1Rpc">): ExitCosigner | undefined {
	return undefined
}
