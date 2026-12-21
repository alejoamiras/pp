/** The sandbox generation's ASP registry, bound to the local ASP key and window. */
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { Contract, getContractInstanceFromInstantiationParams } from "@aztec-labs/aztec.js/contracts"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { PublicKeys } from "@aztec-labs/aztec.js/keys"
import type { Address } from "viem"
import { aspRootRegistryArtifact } from "../../src/asp-registry-artifact"
import type { L2Ctx } from "../generation"
import { lc, localAspArgs } from "./constants"

/** Fixed, with a universal deploy, so the registry's address (and the hub's, which binds it) depends only on its arguments. */
const SANDBOX_ASP_REGISTRY_SALT = new Fr(1n)

/**
 * Deploys the registry with `l2.from` as admin, poster and birth intake and `LOCAL_ASP` as its key and window, or adopts
 * the one a kept chain already holds at that address. The address commits to the class, salt and constructor arguments,
 * but an instance published without running its constructor sits there too: this checks neither initialization nor the
 * class-update lock, so a caller must (`deployGeneration` does, before any send).
 */
export async function ensureSandboxAspRegistry(l2: L2Ctx): Promise<Address> {
	const args = [l2.from, l2.from, l2.from, ...localAspArgs()]
	const salt = SANDBOX_ASP_REGISTRY_SALT
	const instance = await getContractInstanceFromInstantiationParams(aspRootRegistryArtifact, {
		constructorArgs: args,
		constructorArtifact: "constructor",
		salt,
		deployer: AztecAddress.ZERO,
		publicKeys: PublicKeys.default(),
	})
	const address = lc(instance.address.toString())
	if (await l2.node.getContract(instance.address)) {
		console.log(`  AspRootRegistry: ${address} (already deployed)`)
		return address
	}
	await Contract.deploy(l2.wallet, aspRootRegistryArtifact, args, "constructor", { salt, universalDeploy: true } as never).send(
		l2.deployOpts as never,
	)
	if (!(await l2.node.getContract(instance.address))) throw new Error(`ASP registry ${address} is not deployed at its derived address`)
	console.log(`  AspRootRegistry: ${address}`)
	return address
}
