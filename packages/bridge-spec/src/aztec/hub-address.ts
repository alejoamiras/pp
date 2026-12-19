/**
 * The `TokenBridgeHub` instance for one L1 factory, from values alone: a universal deploy (deployer
 * zero) salted with the factory address as a field, initialized by `constructor(token_class_id,
 * l1_factory, asp_registry)`, under the class `artifact` builds. Imports no artifact itself, so Node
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
}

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
 * @throws when `tokenClassId` is not 32-byte hex, `factory` not 20-byte 0x hex (checksum not required),
 *   or the artifact has no such initializer.
 */
export function hubInstance(
	artifact: ContractArtifact,
	p: HubParams,
	salt: Fr = hubSalt(p.factory),
	constructorName = "constructor",
): Promise<ContractInstanceWithAddress> {
	if (!/^0x[0-9a-fA-F]{64}$/.test(p.tokenClassId)) throw new Error("tokenClassId must be 32-byte hex")
	const factory = EthAddress.fromString(factoryHex(p.factory))
	return getContractInstanceFromInstantiationParams(artifact, {
		constructorArgs: [Fr.fromHexString(p.tokenClassId), factory, AztecAddress.fromStringUnsafe(p.registry)],
		constructorArtifact: constructorName,
		salt,
		publicKeys: PublicKeys.default(),
		deployer: AztecAddress.ZERO,
	})
}
