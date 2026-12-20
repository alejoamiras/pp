/**
 * The nullifier binder: the one nullifier a spent note has, under its owner's master nullifier hiding key. Under a
 * forged proof the token's `msg_sender` checks are void, so the key's holder is the note's only spender; the owner's
 * address commits to the key's public half through `npkMHash`.
 */
import type { GrumpkinScalar } from "@aztec-labs/foundation/curves/grumpkin"
import type { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { computeAppNullifierHidingKey, derivePublicKeyFromSecretKey, hashPublicKey } from "@aztec-labs/stdlib/keys"
import { noteNullifier, siloedNullifier } from "@pp/bridge-spec/aztec/notes"
import type { SpentNote } from "./policy-signer"

/**
 * Whether the spend's `nhkM` is its owner's: `hash(nhkM·G)` is the `npkMHash` the owner's address commits to. The
 * address itself is checked against its public keys when the request parses.
 */
export async function bindsOwner(spend: Pick<SpentNote, "owner" | "binder">): Promise<boolean> {
	const npkM = await derivePublicKeyFromSecretKey(spend.binder.nhkM)
	return !npkM.isInfinite && (await hashPublicKey(npkM)).equals(spend.owner.publicKeys.npkMHash)
}

/**
 * The siloed nullifier the token emits when it spends the note whose unique hash is `uniqueNoteHash`:
 * `silo(token, poseidon2([unique, nhk_app], NOTE_NULLIFIER))`, `nhk_app` derived from `nhkM` for `token`.
 */
export async function spendNullifier(nhkM: GrumpkinScalar, token: AztecAddress, uniqueNoteHash: bigint): Promise<bigint> {
	const nhkApp = (await computeAppNullifierHidingKey(nhkM, token)).toBigInt()
	return siloedNullifier({ contract: token, nullifier: await noteNullifier({ uniqueNoteHash, nhkApp }) })
}
