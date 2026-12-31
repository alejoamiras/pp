/**
 * The refusals of a build whose manifest names the enclave signer, whose hub is checked; every other build bundles
 * `checked-hub.stub.ts`. Plain data, so the entry chunk can carry it.
 */
import type { CheckedHubPolicy } from "../capabilities"

/** In every build whose manifest names the enclave signer and in no other: the bundle check's positive control. */
export const CHECKED_HUB_SENTINEL = "pp-checked-hub:signer-builds-only"

export const CHECKED_HUB: CheckedHubPolicy | undefined = {
	marker: CHECKED_HUB_SENTINEL,
	refused: {
		// It makes protected notes in a transaction that publishes no S1, which the token's discovery under a checked hub
		// never stores. A private send, from one label or several, publishes one through the wallet's seal (`#screened-s1`).
		transferPair: "UNSIGNED_OUTPUTS",
	},
}
