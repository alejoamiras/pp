/** What every build whose manifest names no enclave signer bundles: its claims publish no S1. */
import type { StackManifest } from "@pp/bridge-core"
import type { PublicClient } from "viem"
import type { ClaimSealer } from "./claim-s1"

export function claimSealer(_m: StackManifest, _reads: Pick<PublicClient, "readContract">): ClaimSealer | undefined {
	return undefined
}
