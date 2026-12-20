/**
 * The key a wallet seals for an account it imported for the bridge, derived in the runner from the account's seed
 * with the libraries alone, so a spec can check what a wallet sealed against a value the wallet did not compute.
 */
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import type { GrumpkinScalar } from "@aztec-labs/foundation/curves/grumpkin"
import { deriveMasterNullifierHidingSecretKey } from "@aztec-labs/stdlib/keys"
import { deriveNuloAccountKeys } from "@nulo-sh/wallet-crypto"

/** The master nullifier hiding key (`nhkM`) of the account `secret` derives. */
export async function masterNhkOf(secret: `0x${string}`): Promise<GrumpkinScalar> {
	return deriveMasterNullifierHidingSecretKey((await deriveNuloAccountKeys(Fr.fromHexString(secret))).secretKey)
}
