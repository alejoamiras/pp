/** What every build whose target is not the local stack bundles: no cosigner, so no exit settles. */
import type { ExitCosigner, StackManifest } from "@pp/bridge-core"
import type { SignerTransport } from "@pp/bridge-core/policy-signer"

export function exitCosigner(_m: Pick<StackManifest, "chainId" | "l1Rpc">, _front?: SignerTransport): ExitCosigner | undefined {
	return undefined
}
