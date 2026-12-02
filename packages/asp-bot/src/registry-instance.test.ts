import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { getContractClassFromArtifact } from "@aztec-labs/aztec.js/contracts"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { aspRootRegistryArtifact } from "@pp/bridge-core/asp-registry-artifact"
import type { Hex } from "@pp/label-paths"
import { describe, expect, it } from "vitest"
import { registryInstance } from "./registry-instance"

describe("the registry's instance at start", () => {
	it("is taken only for the address asked and the registry's own class", async () => {
		const at = (await AztecAddress.random()).toString() as Hex
		const { id } = await getContractClassFromArtifact(aspRootRegistryArtifact)
		const node = (address: AztecAddress, currentContractClassId: Fr) => ({
			getContract: async () => ({ address, currentContractClassId }) as never,
		})
		const right = await registryInstance(at, node(AztecAddress.fromStringUnsafe(at), id))
		expect(right.registry.toString()).toBe(at)
		await expect(registryInstance(at, node(await AztecAddress.random(), id))).rejects.toThrow(
			`node: answered another contract for the registry ${at}`,
		)
		await expect(registryInstance(at, node(AztecAddress.fromStringUnsafe(at), Fr.random()))).rejects.toThrow(
			new RegExp(`^registry ${at} runs class 0x[0-9a-f]{64}, not the ASP root registry's ${id}$`),
		)
		await expect(registryInstance(at, { getContract: async () => undefined })).rejects.toThrow(`node: no registry at ${at}`)
		// A whole address followed by more text is refused without echoing it, before any lookup.
		let asked = 0
		const counting = { getContract: async () => (asked++, undefined) }
		const long = `${at}zz https://user:key@node.example` as Hex
		await expect(registryInstance(long, counting)).rejects.toThrow(/^registry: not an Aztec address$/)
		expect(asked).toBe(0)
		// Upper-case hex is the same address, and the lines name it in lower case.
		const upper = `0x${at.slice(2).toUpperCase()}` as Hex
		await expect(registryInstance(upper, { getContract: async () => undefined })).rejects.toThrow(`node: no registry at ${at}`)
	})
})
