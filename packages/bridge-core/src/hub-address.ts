/**
 * The `TokenBridgeHub` instance for one L1 factory, from values alone: a universal deploy (deployer
 * zero) salted with the factory address as a field, initialized by `constructor(token_class_id,
 * l1_factory, asp_registry)`, under the class `artifact` builds. Imports no artifact itself, so Node
 * loads it as it is (the web build does) and a caller may derive under another tree's class.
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

/** One factory has one hub: its salt is the factory address as a field. */
export function hubSalt(factory: string): Fr {
	return new Fr(BigInt(factory))
}

/**
 * @param salt the deploy's salt; a manifest records it, and a deploy uses `hubSalt(factory)`.
 * @param constructorName the initializer a manifest records.
 * @throws when `tokenClassId` is not 32-byte hex, `factory` not 20-byte hex, or the artifact has no such initializer.
 */
export function hubInstance(
	artifact: ContractArtifact,
	p: HubParams,
	salt: Fr = hubSalt(p.factory),
	constructorName = "constructor",
): Promise<ContractInstanceWithAddress> {
	if (!/^0x[0-9a-fA-F]{64}$/.test(p.tokenClassId)) throw new Error("tokenClassId must be 32-byte hex")
	return getContractInstanceFromInstantiationParams(artifact, {
		constructorArgs: [Fr.fromHexString(p.tokenClassId), EthAddress.fromString(p.factory), AztecAddress.fromStringUnsafe(p.registry)],
		constructorArtifact: constructorName,
		salt,
		publicKeys: PublicKeys.default(),
		deployer: AztecAddress.ZERO,
	})
}
