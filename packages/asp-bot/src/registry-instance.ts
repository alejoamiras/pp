import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { getContractClassFromArtifact } from "@aztec-labs/aztec.js/contracts"
import type { AztecNode } from "@aztec-labs/aztec.js/node"
import { aspRootRegistryArtifact } from "@pp/bridge-core/asp-registry-artifact"
import type { Hex } from "@pp/label-paths"
import { fixed } from "./error-text"

/**
 * The registry's instance, refused unless the node answers for that address and it runs the class of the artifact
 * this bot was built with: a bot built from another tree would register a wrong artifact, which the PXE accepts
 * silently, and then fail every tick. The registry has no upgrade path, so its current class is the one it was
 * deployed with.
 */
export async function registryInstance(registryAt: Hex, node: Pick<AztecNode, "getContract">) {
	const registry = AztecAddress.fromStringUnsafe(registryAt)
	const instance = await node.getContract(registry)
	if (!instance) throw fixed(new Error(`node: no registry at ${registryAt}`))
	if (!instance.address.equals(registry)) throw fixed(new Error(`node: answered another contract for the registry ${registryAt}`))
	const { id } = await getContractClassFromArtifact(aspRootRegistryArtifact)
	const now = instance.currentContractClassId
	if (!now.equals(id)) throw fixed(new Error(`registry ${registryAt} runs class ${now}, not the ASP root registry's ${id}`))
	return { registry, instance }
}
