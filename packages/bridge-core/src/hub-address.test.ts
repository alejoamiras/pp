import { readFileSync } from "node:fs"
import { join } from "node:path"
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { computeInitializationHashFromEncodedArgs } from "@aztec-labs/stdlib/contract"
import { describe, expect, it } from "vitest"
import { hubInstance, hubSalt, NO_HUB_TEE } from "@pp/bridge-spec/aztec"
import { tokenBridgeHubArtifact } from "./artifacts"
import { HUB_CONSTRUCTOR, hubConstructorArgs } from "./client/validity-request/link"

const MANIFEST = join(import.meta.dirname, "..", "fixtures", "sandbox-manifest.json")
const recordedHub = (): { address: string; salt: string; constructorArgs: [string, string, string, string, string] } =>
	JSON.parse(readFileSync(MANIFEST, "utf8")).bridge.l2.hub
const hex32 = (v: bigint) => `0x${v.toString(16).padStart(64, "0")}`

describe("hubInstance", () => {
	it("derives the hub a sandbox deploy of this tree recorded, from its constructor args and the default salt", async () => {
		const hub = recordedHub()
		const [tokenClassId, factory, registry, teeRegistry, teeL2Recipient] = hub.constructorArgs
		const tee = { teeRegistry, teeL2Recipient }
		expect(hubSalt(factory).toString()).toBe(hub.salt)
		expect((await hubInstance(tokenBridgeHubArtifact, { tokenClassId, factory, registry, ...tee })).address.toString()).toBe(
			hub.address,
		)
		// Any letter case is the same factory, even one whose checksum fails; bare digits are refused, not read as decimal.
		const badChecksum = factory.replace(/[a-f]/, (c: string) => c.toUpperCase())
		expect(
			(await hubInstance(tokenBridgeHubArtifact, { tokenClassId, factory: badChecksum, registry, ...tee })).address.toString(),
		).toBe(hub.address)
		expect(() => hubSalt(factory.slice(2))).toThrow(/20-byte 0x hex/)
	})

	it("encodes the registry and the TEE pair as a validity link does, from zero through the deployed registry to the field's largest value", async () => {
		const [tokenClassId, factory, registry] = recordedHub().constructorArgs
		// From 2^160 up, a truncation to an Ethereum address changes the deployed registry; the field's largest value sets
		// bit 253, which a narrowing to 253 bits drops.
		expect(BigInt(registry)).toBeGreaterThanOrEqual(1n << 160n)
		const checked = { teeRegistry: `0x${"7e".repeat(20)}`, teeL2Recipient: hex32(Fr.MODULUS - 1n) }
		for (const [r, tee] of [
			[hex32(0n), NO_HUB_TEE],
			[registry, checked],
			[hex32(Fr.MODULUS - 1n), NO_HUB_TEE],
		] as const) {
			const instance = await hubInstance(tokenBridgeHubArtifact, { tokenClassId, factory, registry: r, ...tee })
			const linkArgs = hubConstructorArgs(Fr.fromHexString(tokenClassId), factory, AztecAddress.fromStringUnsafe(r), tee)
			// Both encodings below go through the same address-to-field conversion; this pins it to the values.
			expect(
				linkArgs.slice(2).map((f) => f.toBigInt()),
				r,
			).toEqual([r, tee.teeRegistry, tee.teeL2Recipient].map(BigInt))
			expect(instance.initializationHash.toString(), r).toBe(
				(await computeInitializationHashFromEncodedArgs(HUB_CONSTRUCTOR, linkArgs)).toString(),
			)
		}
		// A registry outside the field is refused, never reduced into it; so is one TEE value without the other.
		await expect(
			(async () => hubInstance(tokenBridgeHubArtifact, { tokenClassId, factory, registry: hex32(Fr.MODULUS), ...NO_HUB_TEE }))(),
		).rejects.toThrow(/field modulus/)
		await expect(
			(async () =>
				hubInstance(tokenBridgeHubArtifact, {
					tokenClassId,
					factory,
					registry,
					...NO_HUB_TEE,
					teeRegistry: checked.teeRegistry,
				}))(),
		).rejects.toThrow(/both be set or both be zero/)
	})
})
