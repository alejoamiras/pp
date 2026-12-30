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
		// Only the ragequit goes out through the enclave on this build (`#ragequit-s1`), and its wallet refuses to send any
		// other hub exit.
		exitPublic: "EXITS_UNAVAILABLE",
		exitPrivate: "EXITS_UNAVAILABLE",
		exitPrivatePair: "EXITS_UNAVAILABLE",
		// Each makes protected notes in a transaction that publishes no S1, which the token's discovery under a checked hub
		// never stores. A private send, from one label or several, publishes one through the wallet's seal (`#screened-s1`).
		transferPair: "UNSIGNED_OUTPUTS",
		unshield: "UNSIGNED_OUTPUTS",
		unshieldPair: "UNSIGNED_OUTPUTS",
		// A request is paid from a public balance, which nothing on this build funds: unshields and exits are refused, and
		// a public note comes only from a shield or a paid request, which each spend one.
		openRequest: "REQUESTS_UNPAYABLE",
	},
}
