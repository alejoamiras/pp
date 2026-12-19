/**
 * The `register_signer` message `TeeRegistry._recordTee` sends when it records an enclave's secp256k1 key: the leaf a
 * settle's `reg` proves for the key that signed S1.
 */
import { keccak256 } from "@aztec-labs/foundation/crypto/keccak"
import { sha256ToField } from "@aztec-labs/foundation/crypto/sha256"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { computeSecretHash } from "@aztec-labs/stdlib/hash"
import { L1Actor, L1ToL2Message, L2Actor } from "@aztec-labs/stdlib/messaging"
import type { LinkCore } from "@pp/bridge-spec/aztec/link"

const REGISTER_SIGNER = keccak256(Buffer.from("register_signer(bytes32,bytes32)")).subarray(0, 4)

/** Registration is permissionless: `TeeRegistry`'s `PORTAL_CONSTANT_SECRET_HASH` is `compute_secret_hash([0])`. */
const secretHash = () => computeSecretHash(Fr.ZERO)

/**
 * The message for the key `x ‖ y` (64 bytes) as the L1→L2 tree holds it at `index`: content
 * `sha256ToField(selector ‖ x ‖ y)` from `core.teeRegistry` to `core.teeL2Recipient`, under the permissionless secret.
 * @throws RangeError when `publicKey` is not 64 bytes, and whatever the Aztec types throw for a malformed `core`
 */
export async function registrationLeaf(
	core: Pick<LinkCore, "teeRegistry" | "chainId" | "teeL2Recipient" | "rollupVersion">,
	publicKey: Buffer,
	index: bigint,
): Promise<Fr> {
	if (publicKey.length !== 64) throw new RangeError("a secp256k1 key is 64 bytes, x then y")
	const content = sha256ToField([Buffer.concat([REGISTER_SIGNER, publicKey])])
	const sender = new L1Actor(EthAddress.fromString(core.teeRegistry), Number(core.chainId))
	const recipient = new L2Actor(AztecAddress.fromStringUnsafe(core.teeL2Recipient), Number(core.rollupVersion))
	return new L1ToL2Message(sender, recipient, content, await secretHash(), new Fr(index)).hash()
}
