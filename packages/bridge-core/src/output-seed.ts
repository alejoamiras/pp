/** The capsule every transaction that writes a token's protected outputs carries. */
import type { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { sha256ToField } from "@aztec-labs/foundation/crypto/sha256"
import { Capsule, ExecutionPayload } from "@aztec-labs/stdlib/tx"

/** `OUTPUT_SEED_CAPSULE` of `labelled_token/src/outputs.nr`. */
export const OUTPUT_SEED_SLOT: Fr = sha256ToField([Buffer.from("PP_LABELLED_TOKEN::OUTPUT_SEED")])

/**
 * The output seed capsule for `token`: the token derives each protected output's randomness from it and fails
 * without it. One fresh seed per transaction draft, the same for its simulation and its proof, since the outputs'
 * hashes must not repeat across transactions. `seed` is for a caller that must repeat a draft exactly.
 * @throws on a zero seed, which the token refuses
 */
export function outputSeedCapsule(token: AztecAddress, seed: Fr = Fr.random()): Capsule {
	if (seed.isZero()) throw new Error("zero output seed")
	return new Capsule(token, OUTPUT_SEED_SLOT, [seed])
}

/**
 * `payload` with exactly one output seed capsule for `token`, a fresh one (or `seed`) in place of any it held. A
 * transaction merged from several drafts needs it: each draft brought its own seed or none, and two capsules for
 * one slot leave the seed the token reads to the wallet's merge order.
 * @throws on a zero seed, as `outputSeedCapsule`
 */
export function withOneOutputSeed(payload: ExecutionPayload, token: AztecAddress, seed?: Fr): ExecutionPayload {
	const others = payload.capsules.filter((c) => !(c.contractAddress.equals(token) && c.storageSlot.equals(OUTPUT_SEED_SLOT)))
	const capsules = [...others, outputSeedCapsule(token, seed)]
	return new ExecutionPayload(payload.calls, payload.authWitnesses, capsules, payload.extraHashedArgs, payload.feePayer)
}
