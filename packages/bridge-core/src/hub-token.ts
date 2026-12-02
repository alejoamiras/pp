/**
 * The L2 token instance a `TokenBridgeHub` derives for an ERC-20, bound to the committed
 * `LabelledToken` class. Pinned against the hub's in-circuit `derive_token` by fixed vectors; the
 * class id is pinned separately (`noir-artifact-classids.test.ts`).
 */
import type { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { type ContractInstanceWithAddress, getContractClassFromArtifact } from "@aztec-labs/aztec.js/contracts"
import { labelledTokenArtifact } from "./artifacts"
import { type HubTokenWords, hubTokenConstructor, hubTokenInstance } from "./hub-token-address"

export {
	type HubTokenParams,
	type HubTokenWords,
	hubTokenConstructor,
	hubTokenConstructorArgs,
	hubTokenInstance,
	hubTokenSalt,
} from "./hub-token-address"

/**
 * `tokenClassId` and `registry` are the ones the hub was constructed with (the manifest's). A class
 * other than the committed one derives addresses this tree's artifact cannot run, so it is refused
 * rather than returned.
 */
export async function deriveHubTokenInstance(
	hub: AztecAddress,
	erc20: string,
	words: HubTokenWords,
	tokenClassId: string,
	registry: AztecAddress,
): Promise<ContractInstanceWithAddress> {
	const committed = (await getContractClassFromArtifact(labelledTokenArtifact)).id.toString()
	if (committed !== tokenClassId) {
		throw new Error(`hub token class mismatch: manifest says ${tokenClassId}, the committed LabelledToken derives ${committed}`)
	}
	return hubTokenInstance(hubTokenConstructor(labelledTokenArtifact), { hub, erc20, words, tokenClassId, registry })
}
