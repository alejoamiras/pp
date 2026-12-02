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
	})
})
