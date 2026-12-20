import { resolveSameOrigin } from "./build/same-origin"
import type { PublicTarget } from "./build/target"

export const target: PublicTarget = resolveSameOrigin(__PP_TARGET__, globalThis.location?.origin)

/** Whether this build's claims publish an S1 the page seals to the enclave signer its manifest names (`#claim-s1`). */
export const claimsPublishS1: boolean = target.stack?.manifest.bridge.signer !== undefined
