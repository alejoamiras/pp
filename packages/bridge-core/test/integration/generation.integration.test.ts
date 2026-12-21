import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { computeContractAddressFromInstance, computeInitializationHashFromEncodedArgs } from "@aztec-labs/stdlib/contract"
import type { Hex } from "viem"
import { describe, expect, it } from "vitest"
import { NO_ASP_REGISTRY, registryClassId } from "../../scripts/generation"
import { flowGenerationBindings, flowHubRegistrations } from "../../scripts/sandbox/bindings"
import { ensureSandboxAspRegistry } from "../../scripts/sandbox/asp-registry"
import { LOCAL_ASP, lc } from "../../scripts/sandbox/constants"
import { actorAddress, l2CtxFor } from "../../scripts/sandbox/l2"
import { assertClassLocked } from "../../src/class-lock"
import { ASP_REGISTRY_CONSTRUCTOR, aspRegistryArgs } from "../../src/client/validity-request/link"
import type { BridgeBlock } from "../../src/manifest-v2"
import { INTEGRATION, sandbox } from "./sandbox"

describe.skipIf(!INTEGRATION)("generation", () => {
	it("binds the vault, starts with entries paused, and creates one portal per manifest token", async () => {
		const { clients, manifest } = await sandbox()
		expect(await flowGenerationBindings(clients.l1, clients.l2.node, manifest.bridge as BridgeBlock)).toContain("entries paused")
	})

	it("registers the deployed tokens on the hub with their portals and leaves the portal-only one for its first claim", async () => {
		const { clients, manifest, usdc, usdt, pxo } = await sandbox()
		const l2 = { wallet: clients.l2.wallet, from: clients.l2.relayer }
		expect(await flowHubRegistrations(l2, manifest.bridge as BridgeBlock, [usdc, usdt], [pxo])).toContain("2 registered")
	})

	it("binds the hub to an ASP registry that a validity link's preimage under the local ASP key and window derives", async () => {
		const { clients, manifest } = await sandbox()
		const { l2 } = manifest.bridge as BridgeBlock
		expect(l2.aspRegistry).not.toBe(NO_ASP_REGISTRY)
		expect(l2.hub.constructorArgs[2]).toBe(l2.aspRegistry)
		const { actorSecret, actorSalt } = clients.handle.l2
		const actor = await actorAddress(clients.l2.wallet, actorSecret as Hex, BigInt(actorSalt))
		const address = AztecAddress.fromStringUnsafe(l2.aspRegistry)
		const deployed = await clients.l2.node.getContract(address)
		if (!deployed) throw new Error(`no ASP registry at ${l2.aspRegistry}`)
		expect(deployed.currentContractClassId.toString()).toBe(await registryClassId())
		// What validityLinkOf accepts: the instance's init hash is this preimage's, and the instance derives its address.
		const roles = lc(actor.toString())
		const preimage = aspRegistryArgs({ admin: roles, poster: roles, birthIntake: roles, ...LOCAL_ASP })
		const initializationHash = await computeInitializationHashFromEncodedArgs(ASP_REGISTRY_CONSTRUCTOR, preimage)
		expect(deployed.initializationHash.toString()).toBe(initializationHash.toString())
		expect(deployed.immutablesHash.toString()).toBe(Fr.ZERO.toString())
		expect((await computeContractAddressFromInstance(deployed)).equals(address)).toBe(true)
		await assertClassLocked(clients.l2.node, l2.aspRegistry, "ASP registry")
		// A re-attach derives the same address and adopts the registry instead of deploying another.
		expect(await ensureSandboxAspRegistry(l2CtxFor(clients.l2, actor))).toBe(l2.aspRegistry)
	})
})
