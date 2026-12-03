/**
 * The commitment a labelled note carries, mirrored by Noir `pp_hash::birth::note_commitment`. A request's
 * `RequestOpened` event holds the commitment with its owner-side opening (label, randomness), so recomputing
 * it for an address shows whether the request's note belongs to that address. Importing this module starts
 * nothing; Barretenberg starts on the first call.
 */
import { poseidon2HashWithSeparator } from "@aztec-labs/foundation/crypto/poseidon"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { assertField } from "./fields"

/** aztec-nr v6.0.0's `DOM_SEP__PARTIAL_NOTE_COMMITMENT`: `poseidon2_hash_bytes("az_dom_sep__partial_note_commitment")` as `u32`. */
export const DOM_SEP__PARTIAL_NOTE_COMMITMENT = 568912195

/**
 * `poseidon2_hash_with_separator([owner, label, randomness], DOM_SEP__PARTIAL_NOTE_COMMITMENT)`: the note's
 * first hash round, before the storage slot and the value.
 *
 * @param a.owner - the owner's Aztec address as a field
 * @param a.label - the note's label
 * @param a.randomness - the note's randomness
 * @returns the commitment, a field
 * @throws {SpecRangeError} `FieldOutOfRange`, as a rejection, for any input outside [0, p); zero is accepted
 * for each. For `randomness` the error names the field and carries no value.
 */
export async function noteCommitment(a: { owner: bigint; label: bigint; randomness: bigint }): Promise<bigint> {
	// Checked before any Fr is built: Fr's constructor echoes a rejected value.
	const fields = [assertField(a.owner, "owner"), assertField(a.label, "label"), assertField(a.randomness, "randomness", true)]
	const frs = fields.map((v) => new Fr(v))
	return (await poseidon2HashWithSeparator(frs, DOM_SEP__PARTIAL_NOTE_COMMITMENT)).toBigInt()
}
