/**
 * The `TokenBridgeHub` instance for one L1 factory, from values alone: a universal deploy (deployer
 * zero) salted with the factory address as a field, initialized by `constructor(token_class_id,
 * l1_factory, asp_registry, tee_registry, tee_l2_recipient)`, under the class `artifact` builds. Imports no artifact itself, so Node
 * loads it as it is through its own subpath (the web build does; the `./aztec` barrel's imports carry no
 * extension) and a caller may derive under another tree's class.
 */
import type { ContractArtifact } from "@aztec-labs/aztec.js/abi"
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { PublicKeys } from "@aztec-labs/aztec.js/keys"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { type ContractInstanceWithAddress, getContractInstanceFromInstantiationParams } from "@aztec-labs/stdlib/contract"

export interface HubParams {
	/** The class the hub derives every token under, as 32-byte hex. */
	tokenClassId: string
	/** The L1 `PortalFactory`, as 20-byte hex. */
	factory: string
	/** The ASP registry the hub passes to every token, as Aztec address hex. */
	registry: string
	/** The L1 TEE registry whose keys sign the S1s a token's discovery takes, as 20-byte hex; zero for a hub with no TEE. */
	teeRegistry: string
	/** That registry's L2 recipient, as Aztec address hex; zero exactly when `teeRegistry` is. */
	teeL2Recipient: string
}

/** The TEE values of a hub whose tokens' discovery checks no S1: a token stores its outputs as standard notes. */
export const NO_HUB_TEE = {
	teeRegistry: "0x0000000000000000000000000000000000000000",
	teeL2Recipient: "0x0000000000000000000000000000000000000000000000000000000000000000",
} as const

/** `factory` as lower-case 0x hex, in any letter case; bare digits would otherwise read as decimal. */
function factoryHex(factory: string): string {
	if (!/^0x[0-9a-fA-F]{40}$/.test(factory)) throw new Error("factory must be a 20-byte 0x hex address")
	return factory.toLowerCase()
}

/** One factory has one hub: its salt is the factory address as a field. */
export function hubSalt(factory: string): Fr {
	return new Fr(BigInt(factoryHex(factory)))
}

/**
 * @param salt the deploy's salt; a manifest records it, and a deploy uses `hubSalt(factory)`.
 * @param constructorName the initializer a manifest records.
 * @throws when `tokenClassId` is not 32-byte hex, `factory` or `teeRegistry` not 20-byte 0x hex (checksum not
 *   required), `teeL2Recipient` not 32-byte hex, one of the two TEE values zero without the other, or the artifact
 *   has no such initializer.
 */
export function hubInstance(
	artifact: ContractArtifact,
	p: HubParams,
	salt: Fr = hubSalt(p.factory),
	constructorName = "constructor",
): Promise<ContractInstanceWithAddress> {
	if (!/^0x[0-9a-fA-F]{64}$/.test(p.tokenClassId)) throw new Error("tokenClassId must be 32-byte hex")
	if (!/^0x[0-9a-fA-F]{40}$/.test(p.teeRegistry)) throw new Error("teeRegistry must be a 20-byte 0x hex address")
	if (!/^0x[0-9a-fA-F]{64}$/.test(p.teeL2Recipient)) throw new Error("teeL2Recipient must be 32-byte hex")
	// The hub's constructor refuses one without the other, so no deploy reaches such an address.
	if ((BigInt(p.teeRegistry) === 0n) !== (BigInt(p.teeL2Recipient) === 0n))
		throw new Error("teeRegistry and teeL2Recipient must both be set or both be zero")
	const factory = EthAddress.fromString(factoryHex(p.factory))
	return getContractInstanceFromInstantiationParams(artifact, {
		constructorArgs: [
			Fr.fromHexString(p.tokenClassId),
			factory,
			AztecAddress.fromStringUnsafe(p.registry),
			EthAddress.fromString(p.teeRegistry.toLowerCase()),
			AztecAddress.fromStringUnsafe(p.teeL2Recipient),
		],
		constructorArtifact: constructorName,
		salt,
		publicKeys: PublicKeys.default(),
		deployer: AztecAddress.ZERO,
	})
}
