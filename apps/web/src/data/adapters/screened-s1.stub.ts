/** What every build whose manifest names no enclave signer bundles: its private send publishes no S1. */
import type { StackManifestJson } from "../../build/target"
import type { ScreenedDeps, SealedSend } from "./screened-s1"

export function screenedS1For(_json: StackManifestJson, _d: ScreenedDeps): SealedSend | undefined {
	return undefined
}
