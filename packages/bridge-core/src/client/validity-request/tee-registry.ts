import { type Address, type Hex, parseAbi, type PublicClient } from "viem"
import { fail } from "./errors"
import { isLeafIndex } from "./ranges"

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
