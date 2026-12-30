import type { BlockHeader } from "@aztec-labs/stdlib/tx"
import type { LinkCore } from "@pp/bridge-spec/aztec"
import { registerSignerLeaf } from "@pp/bridge-spec/aztec/register-signer"
import { type Address, type Hex, parseAbi, type PublicClient } from "viem"
import { holdsLeaf } from "./anchor"
import { fail } from "./errors"
import { isField, isLeafIndex, WORD } from "./ranges"

const REGISTRY_READS = parseAbi(["function $registrationMessages(address) view returns (bytes32 key, uint256 index)"])

/**
 * The `register_signer` message `teeRegistry` holds for `signer`, and its leaf, read on L1 at the reader's latest block.
 * @throws ValidityRequestError `SIGNER_UNREGISTERED` for a zero message; `NODE_INCONSISTENT` for a leaf outside the
 *   L1→L2 tree; a failed read throws as the reader does
 */
export async function registrationMessageOf(
	reader: Pick<PublicClient, "readContract">,
	teeRegistry: Address,
	signer: Address,
): Promise<{ key: Hex; index: bigint }> {
	const [key, index] = await reader.readContract({
		address: teeRegistry,
		abi: REGISTRY_READS,
		functionName: "$registrationMessages",
		args: [signer],
	})
	if (BigInt(key) === 0n) fail("SIGNER_UNREGISTERED")
	if (!isLeafIndex(index)) fail("NODE_INCONSISTENT")
	return { key, index }
}

/** An enclave's registration leaf, as `signerInAnchor` read it on L1 and found it in a request's anchor. */
export type SignerLeaf = { readonly tee: Address; readonly index: bigint }

/**
 * `signer`'s registration leaf, read as `registrationMessageOf` reads it, once the L1→L2 tree at `anchor` holds it: an
 * S1 anchored before that names a key a recipient's wallet may not find yet. Run it before the enclave is asked, so a
 * request anchored too early costs none of a note's few signatures, and publish the S1 at the leaf it returns
 * (`publishedS1`, `publishedSpendS1`), so the index published is the index checked.
 * @throws ValidityRequestError `SIGNER_NOT_IN_ANCHOR` for a leaf at or past the tree's next one; as `registrationMessageOf`
 */
export async function signerInAnchor(
	reader: Pick<PublicClient, "readContract">,
	teeRegistry: Address,
	signer: Address,
	anchor: Pick<BlockHeader, "state">,
): Promise<SignerLeaf> {
	const { index } = await registrationMessageOf(reader, teeRegistry, signer)
	if (!holdsLeaf(anchor, index)) fail("SIGNER_NOT_IN_ANCHOR")
	return { tee: signer, index }
}

/**
 * `registrationMessageOf` for `signer`, whose message must be the `register_signer` leaf of `signer.publicKey` for
 * `core` at the index it names: the registry keeps the message it sent, and one for another link or key does not
 * register this signer.
 * @throws ValidityRequestError as `registrationMessageOf`; `NODE_INCONSISTENT` for a message that is no field element;
 *   `SIGNER_UNREGISTERED` for another leaf; `RangeError` or `SpecRangeError` for a `core` the leaf refuses
 */
export async function signerRegistration(
	reader: Pick<PublicClient, "readContract">,
	teeRegistry: Address,
	core: Pick<LinkCore, "teeRegistry" | "chainId" | "teeL2Recipient" | "rollupVersion">,
	signer: { publicKey: Uint8Array; address: Address },
): Promise<{ key: Hex; index: bigint }> {
	const { key, index } = await registrationMessageOf(reader, teeRegistry, signer.address)
	if (!WORD.test(key) || !isField(BigInt(key))) return fail("NODE_INCONSISTENT")
	if ((await registerSignerLeaf(core, signer.publicKey, index)).toBigInt() !== BigInt(key)) return fail("SIGNER_UNREGISTERED")
	return { key, index }
}
