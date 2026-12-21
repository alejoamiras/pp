/** What every build whose manifest names no enclave signer bundles: its claims publish no S1. */
import type { PublicClient } from "viem"
import type { StackManifestJson } from "../../build/target"
import type { EnclaveSealer } from "./claim-s1"

export function claimSealerFor(_json: StackManifestJson, _reads: Pick<PublicClient, "readContract">): EnclaveSealer | undefined {
	return undefined
}
