/**
 * The `register_signer` message `TeeRegistry._recordTee` sends when it records an enclave's secp256k1 key, and the
 * leaf the Inbox makes of it: what a settle's registration witness proves for the key that signed S1. Registrations
 * share the factory's permissionless consumption secret.
 */
import { sha256ToField } from "@aztec-labs/foundation/crypto/sha256"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { computeSecretHash } from "@aztec-labs/stdlib/hash"
import { L1Actor, L1ToL2Message, L2Actor } from "@aztec-labs/stdlib/messaging"
import type { LinkCore } from "./link"

/** Registration is permissionless: its consumption secret is a public constant. */
export const REGISTER_SECRET = 0n

/** `compute_secret_hash([0])`: the factory's `REGISTER_SECRET_HASH` and `TeeRegistry`'s `PORTAL_CONSTANT_SECRET_HASH`. */
export function registerSecretHash(): Promise<Fr> {
	return computeSecretHash(new Fr(REGISTER_SECRET))
}

/** `keccak256("register_signer(bytes32,bytes32)")[:4]`: verify with `cast sig`. */
export const REGISTER_SIGNER_SELECTOR = "0x958a7681"

/**
 * `selector ‖ x ‖ y`, the call `_recordTee` hashes for the key `x ‖ y`.
 * @throws RangeError when `publicKey` is not 64 bytes
 */
export function registerSignerPreimage(publicKey: Uint8Array): Buffer {
	if (publicKey.length !== 64) throw new RangeError("a secp256k1 key is 64 bytes, x then y")
	return Buffer.concat([Buffer.from(REGISTER_SIGNER_SELECTOR.slice(2), "hex"), publicKey])
}

/** The message's content, `sha256ToField(selector ‖ x ‖ y)`. @throws RangeError as `registerSignerPreimage` */
export const registerSignerContent = (publicKey: Uint8Array): Fr => sha256ToField([registerSignerPreimage(publicKey)])

/** Aztec's actors hold the chain id and rollup version as JS numbers, so a larger value would hash as another. */
function actorNumber(v: bigint, name: string): number {
	if (v < 0n || v > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError(`${name} does not fit an Aztec actor`)
	return Number(v)
}

/**
 * The L1→L2 leaf of the key `x ‖ y`'s registration at tree index `index`: content `registerSignerContent` from
 * `core.teeRegistry` on `core.chainId` to `core.teeL2Recipient` at `core.rollupVersion`, under the permissionless secret.
 * @throws RangeError when `publicKey` is not 64 bytes or `chainId` or `rollupVersion` exceeds 2^53 - 1, and whatever
 * the Aztec types throw for a malformed address
 */
export async function registerSignerLeaf(
	core: Pick<LinkCore, "teeRegistry" | "chainId" | "teeL2Recipient" | "rollupVersion">,
	publicKey: Uint8Array,
	index: bigint,
): Promise<Fr> {
	const sender = new L1Actor(EthAddress.fromString(core.teeRegistry), actorNumber(core.chainId, "chainId"))
	const recipient = new L2Actor(AztecAddress.fromStringUnsafe(core.teeL2Recipient), actorNumber(core.rollupVersion, "rollupVersion"))
	return new L1ToL2Message(sender, recipient, registerSignerContent(publicKey), await registerSecretHash(), new Fr(index)).hash()
}
