import { bundlesExitCosigner } from "./build/exit-cosigner"
import { resolveSameOrigin } from "./build/same-origin"
import type { PublicTarget } from "./build/target"
import { claimsPerTx } from "./data/chunks"

export const target: PublicTarget = resolveSameOrigin(__PP_TARGET__, globalThis.location?.origin)

/** Whether this build's claims publish an S1 the page seals to the enclave signer its manifest names (`#claim-s1`). */
export const claimsPublishS1: boolean = target.stack?.manifest.bridge.signer !== undefined

/** Whether this build bundles an exit co-signer (`#exit-cosigner`); without one the page refuses every exit. */
export const exitsCosigned: boolean = bundlesExitCosigner(target)

/** This build's `claimsPerTx`. */
export const CLAIMS_PER_TX: number = claimsPerTx(claimsPublishS1)
