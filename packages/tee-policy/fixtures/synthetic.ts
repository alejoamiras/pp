/**
 * Builds the trees and leaves of a synthetic chain the way the chain builds them, for tests whose requests must fold
 * to their roots. Nothing here is a recording.
 */
import { keccak256 } from "@aztec-labs/foundation/crypto/keccak"
import { sha256ToField } from "@aztec-labs/foundation/crypto/sha256"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { computeMerkleHash } from "@aztec-labs/stdlib/hash"
import { L1Actor, L1ToL2Message, L2Actor } from "@aztec-labs/stdlib/messaging"
import type { LinkCore } from "@pp/bridge-spec/aztec"
import { registerSecretHash } from "@pp/bridge-spec/aztec"

/**
 * A Merkle tree of `height` holding `leaves` at their indices, every other leaf zero: each empty subtree hashes as an
 * append-only tree's does, so a zero leaf folds to the root a tree without it has.
 */
export async function sparseTree(height: number, leaves: ReadonlyMap<bigint, Fr>) {
	const empty = [Fr.ZERO]
	for (let k = 0; k < height; k++) empty.push(await computeMerkleHash(empty[k]!, empty[k]!))
	const levels: Map<bigint, Fr>[] = [new Map(leaves)]
	for (let k = 0; k < height; k++) {
		const up = new Map<bigint, Fr>()
		const node = (j: bigint) => levels[k]!.get(j) ?? empty[k]!
		for (const i of levels[k]!.keys()) {
			const left = i & ~1n
			if (!up.has(left >> 1n)) up.set(left >> 1n, await computeMerkleHash(node(left), node(left + 1n)))
		}
		levels.push(up)
	}
	const path = (i: bigint) => levels.slice(0, height).map((level, k) => level.get((i >> BigInt(k)) ^ 1n) ?? empty[k]!)
	return { root: levels[height]!.get(0n) ?? empty[height]!, path }
}

/**
 * The `register_signer` message `TeeRegistry._recordTee` sends for the secp256k1 key `x ‖ y` (64 bytes), as the
 * L1→L2 tree holds it at `index`: content `sha256ToField(selector ‖ x ‖ y)` under the permissionless secret.
 */
export async function registrationLeaf(
	core: Pick<LinkCore, "teeRegistry" | "chainId" | "teeL2Recipient" | "rollupVersion">,
	publicKey: Buffer,
	index: bigint,
): Promise<Fr> {
	if (publicKey.length !== 64) throw new RangeError("a secp256k1 key is 64 bytes, x then y")
	const selector = keccak256(Buffer.from("register_signer(bytes32,bytes32)")).subarray(0, 4)
	const content = sha256ToField([Buffer.concat([selector, publicKey])])
	const sender = new L1Actor(EthAddress.fromString(core.teeRegistry), Number(core.chainId))
	const recipient = new L2Actor(AztecAddress.fromStringUnsafe(core.teeL2Recipient), Number(core.rollupVersion))
	return new L1ToL2Message(sender, recipient, content, await registerSecretHash(), new Fr(index)).hash()
}
