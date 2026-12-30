import { type Address, getAddress } from "viem"
import { addressBytes, SpecRangeError } from "./fields"

/**
 * The words a wallet shows for the bridge-keys signature. Every byte is part of the claim key: a change is a new
 * key version (a new `domain.version` and claim-key label), never an edit.
 */
export const BRIDGE_KEYS_TEXT = {
	purpose: "Derive your Label bridge keys, which find, track and claim your bridges to Aztec.",
	scope: "Valid only for this request's network and portal contract.",
	cost: "This is not a transaction. It sends nothing and costs no gas.",
	warning: "Anyone with this signature can test whether an Aztec account received your bridges. Sign only in an app you trust.",
} as const

/**
 * The EIP-712 payload whose signature roots one deployment's claim key and, through it, its journal keys
 * (`deriveClaimKey`). The chain id and the portal in the domain give each deployment its own key; `account` names
 * the signer the caller must verify. The key reveals one thing to whoever holds it: with the public pool leaves and a
 * bridge's public secret hash, whether a guessed Aztec account received that bridge. It claims nothing, since a claim
 * is bound to the account that sends it.
 * @throws SpecRangeError `FieldOutOfRange` for a chain id that is not a positive safe integer, `InvalidAddress` for a
 *   malformed or zero address
 */
export function bridgeKeysTypedData(a: { l1Address: Address; chainId: number; portal: Address }) {
	const { l1Address, chainId, portal } = a
	if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new SpecRangeError("FieldOutOfRange", "chainId", String(chainId))
	addressBytes(l1Address, "l1Address")
	addressBytes(portal, "portal")
	const contract = getAddress(portal)
	return {
		domain: { name: "Label bridge", version: "1", chainId, verifyingContract: contract },
		types: {
			BridgeKeys: [
				{ name: "purpose", type: "string" },
				{ name: "scope", type: "string" },
				{ name: "cost", type: "string" },
				{ name: "warning", type: "string" },
				{ name: "account", type: "address" },
				{ name: "portal", type: "address" },
			],
		},
		primaryType: "BridgeKeys",
		message: { ...BRIDGE_KEYS_TEXT, account: getAddress(l1Address), portal: contract },
	} as const
}
