/**
 * The discovery pin of a build whose manifest names the enclave signer; every other build bundles
 * `discovery-pin.stub.ts`. Plain data, so the entry chunk can carry it.
 */
import type { PinPolicy } from "../capabilities"

/** In every build whose manifest names the enclave signer and in no other: the bundle check's positive control. */
export const DISCOVERY_PIN_SENTINEL = "pp-discovery-pin:signer-builds-only"

export const PIN_POLICY: PinPolicy | undefined = {
	marker: DISCOVERY_PIN_SENTINEL,
	functions: ["store_discovery_pin", "discovery_pin"],
	refused: {
		// Only the ragequit goes out through the enclave on this build (`#ragequit-s1`), and its wallet refuses to send any
		// other hub exit.
		exitPublic: "EXITS_UNAVAILABLE",
		exitPrivate: "EXITS_UNAVAILABLE",
		exitPrivatePair: "EXITS_UNAVAILABLE",
		// Each makes protected notes in a transaction that publishes no S1, which a pinned wallet never stores. A private
		// send from one label publishes one, through the wallet's seal (`#screened-s1`).
		transferLabels: "UNSIGNED_OUTPUTS",
		transferPair: "UNSIGNED_OUTPUTS",
		unshield: "UNSIGNED_OUTPUTS",
		unshieldPair: "UNSIGNED_OUTPUTS",
		// A request is paid from a public balance, which nothing on this build funds: unshields and exits are refused, and
		// a public note comes only from a shield or a paid request, which each spend one.
		openRequest: "REQUESTS_UNPAYABLE",
	},
}
