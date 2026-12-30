/** What every build whose manifest names no enclave signer bundles: its private withdrawal publishes no S1. */
import type { StackManifestJson } from "../../build/target"
import type { SealedExit } from "./screened-exit-s1"
import type { ScreenedDeps } from "./screened-steps"

export function screenedExitS1For(_json: StackManifestJson, _d: ScreenedDeps): SealedExit | undefined {
	return undefined
}
