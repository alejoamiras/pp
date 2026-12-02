import { describe, expect, it, vi } from "vitest"

// A hub artifact whose storage layout names no slot: a binding read must refuse, never derive from nothing.
vi.mock("./artifacts", async (load) => {
	const real = await load<typeof import("./artifacts")>()
	return { ...real, tokenBridgeHubArtifact: { ...real.tokenBridgeHubArtifact, storageLayout: {} } }
})

const { hubPortalAt, hubRegistryAt, hubTokenOfSlot } = await import("./hub-l2")

describe("hub storage slots", () => {
	it("refuses an artifact that declares no token_of, registry or portal_of storage", async () => {
		expect(() => hubTokenOfSlot()).toThrow("the hub artifact declares no token_of storage")
		const node = { getPublicStorageAt: vi.fn() }
		const hub = `0x${"33".repeat(32)}`
		await expect(hubRegistryAt(node, hub)).rejects.toThrow("the hub artifact declares no registry storage")
		await expect(hubPortalAt(node, hub, `0x${"11".repeat(32)}`)).rejects.toThrow("the hub artifact declares no portal_of storage")
		expect(node.getPublicStorageAt).not.toHaveBeenCalled()
	})
})
