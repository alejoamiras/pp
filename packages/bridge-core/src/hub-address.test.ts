import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { tokenBridgeHubArtifact } from "./artifacts"
import { hubInstance, hubSalt } from "./hub-address"

const MANIFEST = join(import.meta.dirname, "..", "fixtures", "sandbox-manifest.json")

describe("hubInstance", () => {
	it("derives the hub a sandbox deploy of this tree recorded, from its constructor args and the default salt", async () => {
		const { hub } = JSON.parse(readFileSync(MANIFEST, "utf8")).bridge.l2
		const [tokenClassId, factory, registry] = hub.constructorArgs
		expect(hubSalt(factory).toString()).toBe(hub.salt)
		expect((await hubInstance(tokenBridgeHubArtifact, { tokenClassId, factory, registry })).address.toString()).toBe(hub.address)
		// Any letter case is the same factory, checksum or not; bare digits are refused, not read as decimal.
		const upper = `0x${factory.slice(2).toUpperCase()}`
		expect((await hubInstance(tokenBridgeHubArtifact, { tokenClassId, factory: upper, registry })).address.toString()).toBe(hub.address)
		expect(() => hubSalt(factory.slice(2))).toThrow(/20-byte 0x hex/)
	})
})
