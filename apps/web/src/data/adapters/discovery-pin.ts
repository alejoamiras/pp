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
		// A public balance's exit makes no S1 the enclave signs, so its collect would find no co-signature. The ragequit
		// and a label's private exit go out through the wallet's seal (`#ragequit-s1`, `#screened-exit-s1`).
		exitPublic: "EXITS_UNAVAILABLE",
		// Each makes protected notes in a transaction that publishes no S1, which a pinned wallet never stores. A private
		// send, from one label or several, publishes one through the wallet's seal (`#screened-s1`).
		transferPair: "UNSIGNED_OUTPUTS",
		unshield: "UNSIGNED_OUTPUTS",
		unshieldPair: "UNSIGNED_OUTPUTS",
		// A request is paid from a public balance, which nothing on this build funds: unshields and exits are refused, and
		// a public note comes only from a shield or a paid request, which each spend one.
		openRequest: "REQUESTS_UNPAYABLE",
	},
}
