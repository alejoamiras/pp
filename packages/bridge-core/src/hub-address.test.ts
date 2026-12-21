import { readFileSync } from "node:fs"
import { join } from "node:path"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { computeInitializationHashFromEncodedArgs } from "@aztec-labs/stdlib/contract"
import { describe, expect, it } from "vitest"
import { hubInstance, hubSalt } from "@pp/bridge-spec/aztec"
import { tokenBridgeHubArtifact } from "./artifacts"
import { HUB_CONSTRUCTOR } from "./client/validity-request/link"

const MANIFEST = join(import.meta.dirname, "..", "fixtures", "sandbox-manifest.json")

describe("hubInstance", () => {
	it("derives the hub a sandbox deploy of this tree recorded, from its constructor args and the default salt", async () => {
		const { hub } = JSON.parse(readFileSync(MANIFEST, "utf8")).bridge.l2
		const [tokenClassId, factory, registry] = hub.constructorArgs
		expect(hubSalt(factory).toString()).toBe(hub.salt)
		const instance = await hubInstance(tokenBridgeHubArtifact, { tokenClassId, factory, registry })
		expect(instance.address.toString()).toBe(hub.address)
		// A validity link encodes the registry as one raw field. Any encoding that keeps zero at zero derives the same hub
		// from a zero registry, so the fixture must hold a deployed one for this to pin the encoding.
		expect(BigInt(registry)).not.toBe(0n)
		const linkArgs = [Fr.fromHexString(tokenClassId), new Fr(BigInt(factory)), Fr.fromHexString(registry)]
		expect(instance.initializationHash.toString()).toBe(
			(await computeInitializationHashFromEncodedArgs(HUB_CONSTRUCTOR, linkArgs)).toString(),
		)
		// Any letter case is the same factory, even one whose checksum fails; bare digits are refused, not read as decimal.
		const badChecksum = factory.replace(/[a-f]/, (c: string) => c.toUpperCase())
		expect((await hubInstance(tokenBridgeHubArtifact, { tokenClassId, factory: badChecksum, registry })).address.toString()).toBe(
			hub.address,
		)
		expect(() => hubSalt(factory.slice(2))).toThrow(/20-byte 0x hex/)
	})
})
