/**
 * The `LabelledToken` instance a `TokenBridgeHub` derives for an ERC-20, from values alone:
 * `deployer = hub`, `salt = erc20`, initialized by `constructor(name, symbol, decimals, hub,
 * registry)` with the factory-attested words, under the class id the hub was constructed with. Only
 * the constructor's encoding comes from an artifact, so a deployment made under an earlier token class
 * still derives on a tree whose class has moved. Relative imports carry their extension so Node loads
 * this module as it is through its own subpath (the web build does; the `./aztec` barrel's imports carry
 * no extension).
 */
import { type ContractArtifact, type FunctionAbi, getAllFunctionAbis } from "@aztec-labs/aztec.js/abi"
import type { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import type { ContractInstanceWithAddress } from "@aztec-labs/aztec.js/contracts"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { PublicKeys } from "@aztec-labs/aztec.js/keys"
import { computeContractAddressFromInstance, computeInitializationHash } from "@aztec-labs/stdlib/contract"
import { wordToNoirString } from "./register-hash.ts"

export interface HubTokenWords {
	nameWord: string
	symbolWord: string
	decimals: number
}

export interface HubTokenParams {
	hub: AztecAddress
	erc20: string
	words: HubTokenWords
	/** The class the hub was constructed with, as 32-byte hex. */
	tokenClassId: string
	/** The ASP registry the hub passes to every token it derives. */
	registry: AztecAddress
}

export function hubTokenSalt(erc20: string): Fr {
	if (!/^0x[0-9a-fA-F]{40}$/.test(erc20)) throw new Error("erc20 must be a 20-byte hex address")
	return new Fr(BigInt(erc20))
}

/**
 * The constructor args exactly as the hub enqueues them (the words as 31-char strings).
 * @throws when a word is not `0x00` and 31 bytes (the hub takes no wider one, and the string drops
 *   the first byte) or `decimals` is not a uint8.
 */
export function hubTokenConstructorArgs(hub: AztecAddress, words: HubTokenWords, registry: AztecAddress): unknown[] {
	for (const [name, w] of [
		["nameWord", words.nameWord],
		["symbolWord", words.symbolWord],
	] as const)
		if (!/^0x00[0-9a-fA-F]{62}$/.test(w)) throw new Error(`${name} must be 0x00 followed by 31 bytes`)
	if (!Number.isInteger(words.decimals) || words.decimals < 0 || words.decimals > 255) throw new Error("decimals must be a uint8")
	return [wordToNoirString(words.nameWord), wordToNoirString(words.symbolWord), words.decimals, hub, registry]
}

/** The `constructor` the hub calls, from a `LabelledToken` artifact. */
export function hubTokenConstructor(artifact: ContractArtifact): FunctionAbi {
	const ctor = getAllFunctionAbis(artifact).find((f) => f.name === "constructor")
	if (!ctor) throw new Error(`${artifact.name} has no constructor`)
	return ctor
}

/**
 * @param constructorAbi the token's `constructor`; its parameters fix how the args encode.
 * @throws when `erc20` is not 20-byte hex or `tokenClassId` not 32-byte hex, or an arg does not encode.
 */
export async function hubTokenInstance(constructorAbi: FunctionAbi, p: HubTokenParams): Promise<ContractInstanceWithAddress> {
	if (!/^0x[0-9a-fA-F]{64}$/.test(p.tokenClassId)) throw new Error("tokenClassId must be 32-byte hex")
	const classId = Fr.fromHexString(p.tokenClassId)
	const instance = {
		version: 2 as const,
		currentContractClassId: classId,
		originalContractClassId: classId,
		initializationHash: await computeInitializationHash(constructorAbi, hubTokenConstructorArgs(p.hub, p.words, p.registry)),
		immutablesHash: Fr.ZERO,
		publicKeys: PublicKeys.default(),
		salt: hubTokenSalt(p.erc20),
		deployer: p.hub,
	}
	return { ...instance, address: await computeContractAddressFromInstance(instance) }
}
