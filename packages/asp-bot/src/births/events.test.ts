import { labelledTokenArtifact } from "@pp/labelled-token"
import { describe, expect, it } from "vitest"
import { eventMeta } from "./events"

describe("the token's birth events", () => {
	// The reader decodes these by field name: a renamed or retyped field must fail here, not match nothing.
	it("keep the selectors and fields the reader decodes", async () => {
		const names = ["BirthAnnouncement", "ShieldDebited", "RequestPaid"]
		const metas = await Promise.all(names.map((n) => eventMeta(labelledTokenArtifact, n)))
		expect(metas.map((m) => [m.eventSelector.toString(), m.fieldNames])).toEqual([
			["0x778870e7", ["label", "secret", "owner", "amount"]],
			["0xeefdfab5", ["birth_id", "owner", "amount"]],
			["0x01b43441", ["commitment", "payer", "amount", "eph_x", "intake"]],
		])
		await expect(eventMeta(labelledTokenArtifact, "Missing")).rejects.toThrow("has no event Missing")
	})
})
