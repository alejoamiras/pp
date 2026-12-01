import { describe, expect, it, vi } from "vitest"

// A hub artifact compiled without its events: the ticket layouts must come from the artifact, never a guess.
vi.mock("../artifacts", async (load) => {
	const real = await load<typeof import("../artifacts")>()
	const hub = real.tokenBridgeHubArtifact
	const structs = { ...hub.outputs.structs, events: undefined }
	return { ...real, tokenBridgeHubArtifact: { ...hub, outputs: { ...hub.outputs, structs } } }
})

const { ticketEvents } = await import("./exits-chain")

describe("ticketEvents", () => {
	it("refuses a hub artifact that declares no ticket event as a deployment mismatch", async () => {
		await expect(ticketEvents()).rejects.toMatchObject({ code: "DEPLOYMENT_MISMATCH", source: "TicketEventMissing" })
	})
})
