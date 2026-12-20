import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { sha256ToField } from "@aztec-labs/foundation/crypto/sha256"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import type { OffchainEffect } from "@aztec-labs/stdlib/tx"
import { PRIVATE_BALANCES_SLOT } from "@pp/tee-policy/notes"
import type { CreatedNote } from "@pp/tee-policy/policy-signer"
import { fail } from "./errors"

/** `OUTPUT_EFFECT_ID` of `labelled_token/src/outputs.nr`. */
export const OUTPUT_EFFECT_ID: Fr = sha256ToField([Buffer.from("PP_LABELLED_TOKEN::OUTPUT_EFFECT")])

/** `OutputEffect`'s serialization: id, owner, storage slot, randomness, label, value. */
const OUTPUT_EFFECT_FIELDS = 6
const VALUE_LIMIT = 1n << 128n

/**
 * The protected outputs `token` wrote in a simulated transaction, in the order its calls wrote them: one for each
 * offchain effect `token` emitted under `OUTPUT_EFFECT_ID`. A simulation is the client's own, so its effects are input:
 * any other contract's effect, or the token's other effects, are skipped, and an output effect is taken as it reads.
 * @throws ValidityRequestError `INPUT_INVALID` for an output effect of another length, at another slot than the private
 *   balances (where the policy derives every output's hash), with a value past `u128`, or with a zero randomness
 */
export function outputsOf(simulation: { offchainEffects: readonly OffchainEffect[] }, token: AztecAddress): CreatedNote[] {
	const ours = simulation.offchainEffects.filter((e) => e.contractAddress.equals(token) && e.data[0]?.equals(OUTPUT_EFFECT_ID))
	return ours.map(({ data }) => {
		if (data.length !== OUTPUT_EFFECT_FIELDS) return fail("INPUT_INVALID")
		const [, owner, slot, randomness, label, value] = data as [Fr, Fr, Fr, Fr, Fr, Fr]
		const inRange = slot.toBigInt() === PRIVATE_BALANCES_SLOT && value.toBigInt() < VALUE_LIMIT && !randomness.isZero()
		if (!inRange) return fail("INPUT_INVALID")
		return {
			owner: new AztecAddress(owner),
			label: new Fr(label.toBigInt()),
			value: value.toBigInt(),
			randomness: new Fr(randomness.toBigInt()),
		}
	})
}
