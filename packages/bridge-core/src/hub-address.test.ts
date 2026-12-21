import { readFileSync } from "node:fs"
import { join } from "node:path"
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { computeInitializationHashFromEncodedArgs } from "@aztec-labs/stdlib/contract"
import { describe, expect, it } from "vitest"
import { hubInstance, hubSalt } from "@pp/bridge-spec/aztec"
import { tokenBridgeHubArtifact } from "./artifacts"
import { HUB_CONSTRUCTOR, hubConstructorArgs } from "./client/validity-request/link"

const FIXTURES = join(import.meta.dirname, "..", "fixtures")
const hubOf = (file: string): { address: string; salt: string; constructorArgs: [string, string, string] } =>
	JSON.parse(readFileSync(join(FIXTURES, file), "utf8")).bridge.l2.hub
const hex32 = (v: bigint) => `0x${v.toString(16).padStart(64, "0")}`

describe("hubInstance", () => {
	it.each(["sandbox-manifest.json", "sandbox-manifest-no-registry.json"])(
		"derives the hub a sandbox deploy recorded in %s, from its constructor args and the default salt",
		async (file) => {
			const hub = hubOf(file)
			const [tokenClassId, factory, registry] = hub.constructorArgs
			expect(hubSalt(factory).toString()).toBe(hub.salt)
			expect((await hubInstance(tokenBridgeHubArtifact, { tokenClassId, factory, registry })).address.toString()).toBe(hub.address)
			// Any letter case is the same factory, even one whose checksum fails; bare digits are refused, not read as decimal.
			const badChecksum = factory.replace(/[a-f]/, (c: string) => c.toUpperCase())
			expect((await hubInstance(tokenBridgeHubArtifact, { tokenClassId, factory: badChecksum, registry })).address.toString()).toBe(
				hub.address,
			)
			expect(() => hubSalt(factory.slice(2))).toThrow(/20-byte 0x hex/)
		},
	)

	it("encodes the registry as a validity link does, from the deployed registry to the field's largest value", async () => {
		const [tokenClassId, factory, registry] = hubOf("sandbox-manifest.json").constructorArgs
		// From 2^160 up, a truncation to an Ethereum address changes the deployed registry; the field's largest value sets
		// bit 253, which a narrowing to 253 bits drops.
		expect(BigInt(registry)).toBeGreaterThanOrEqual(1n << 160n)
		for (const r of [registry, hex32(Fr.MODULUS - 1n)]) {
			const instance = await hubInstance(tokenBridgeHubArtifact, { tokenClassId, factory, registry: r })
			const linkArgs = hubConstructorArgs(Fr.fromHexString(tokenClassId), factory, AztecAddress.fromStringUnsafe(r))
			expect(instance.initializationHash.toString(), r).toBe(
				(await computeInitializationHashFromEncodedArgs(HUB_CONSTRUCTOR, linkArgs)).toString(),
			)
		}
		// A registry outside the field is refused, never reduced into it.
		await expect(
			(async () => hubInstance(tokenBridgeHubArtifact, { tokenClassId, factory, registry: hex32(Fr.MODULUS) }))(),
		).rejects.toThrow(/field modulus/)
	})
})
