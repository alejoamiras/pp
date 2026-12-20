import { describe, expect, it } from "vitest"

import { NsmAttestationProvider } from "./nsm-attestation-provider"

// Stand-ins for the helper: `cat` prints the user data it reads, `true` exits 0 having printed nothing.
describe("the NSM attestation provider", () => {
	it("writes the user data to the helper and returns what it prints", async () => {
		const userData = Buffer.from("user-data")
		expect((await new NsmAttestationProvider("cat").attest(userData)).equals(userData)).toBe(true)
	})

	it("refuses a helper that exits 0 having printed nothing", async () => {
		await expect(new NsmAttestationProvider("true").attest(Buffer.from("user-data"))).rejects.toThrow("no document")
	})
})
