// A stand-in validity policy, for tests of the method around the policy: the transport, the sealing, the signer, its
// memo and its cap. The image deletes `src/testing/`, so no measured image runs it.
import type { ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import { VALIDITY_REFUSALS, ValidityRefusedError } from "@pp/tee-policy/refusals"
import type { ValidityBodyV1 } from "@pp/tee-policy/s1"
import { checkSettle } from "@pp/tee-policy/settle"

import type { EnclavePolicy } from "../policy-signer"

type Hex = `0x${string}`

const word = (n: bigint): Hex => `0x${n.toString(16).padStart(64, "0")}`

/** A claim of this amount is refused with the first validity refusal; one of `FAULT_AMOUNT` makes the check throw. */
export const REFUSED_AMOUNT = 0n
export const FAULT_AMOUNT = 1n

/**
 * The stand-in check: a claim's nullifier is a required nullifier, an output's randomness a siloed note hash and an
 * exit's first label an exit message hash, so a test picks the body by picking the request. Its fault's message holds
 * the first claim's salt, so a test can tell whether a fault's message reaches the wire or stderr.
 */
export const STUB_POLICY: EnclavePolicy = {
	checkSettle,
	checkValidity: async (req: ValidityRequestV1): Promise<ValidityBodyV1> => {
		if (req.claims.some((c) => c.amount === REFUSED_AMOUNT)) throw new ValidityRefusedError(VALIDITY_REFUSALS[0])
		if (req.claims.some((c) => c.amount === FAULT_AMOUNT)) throw new Error(`the stand-in check failed: ${req.claims[0]!.salt}`)
		return {
			kind: req.kind,
			linkHash: word(0x11n),
			anchorBlockHash: word(0x22n),
			requiredNullifiers: req.claims.map((c) => c.nullifier.toString() as Hex),
			siloedNoteHashes: req.outputs.map((o) => o.randomness.toString() as Hex),
			exitMessageHashes: req.exits.map((e) => e.parts[0]!.label.toString() as Hex),
		}
	},
}
