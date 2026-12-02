import { EventSelector } from "@aztec-labs/stdlib/abi"
import { getContractInstanceFromInstantiationParams } from "@aztec-labs/stdlib/contract"
import { describe, expect, it, vi } from "vitest"
import { ticketEvents } from "./exits-chain"
import { sponsoredFpcAddress } from "./payload"

// Each value is computed once per process, so this file owns the first computation of each.
vi.mock("@aztec-labs/stdlib/contract", async (actual) => {
	const m = await actual<typeof import("@aztec-labs/stdlib/contract")>()
	return { ...m, getContractInstanceFromInstantiationParams: vi.fn(m.getContractInstanceFromInstantiationParams) }
})

const backendDown = () => new Error("the hashing backend failed to start")

describe("values computed once per process", () => {
	it("computes the ticket events again after a first computation that failed, then keeps them", async () => {
		const select = vi.spyOn(EventSelector, "fromSignature").mockRejectedValueOnce(backendDown())
		await expect(ticketEvents()).rejects.toThrow("the hashing backend failed to start")
		const events = await ticketEvents()
		expect(Object.keys(events).sort()).toEqual(["public", "ragequit"])
		expect(await ticketEvents()).toBe(events)
		select.mockRestore()
	})

	it("derives the SponsoredFPC's address again after a first derivation that failed, then keeps it", async () => {
		vi.mocked(getContractInstanceFromInstantiationParams).mockRejectedValueOnce(backendDown())
		await expect(sponsoredFpcAddress()).rejects.toThrow("the hashing backend failed to start")
		const address = await sponsoredFpcAddress()
		expect(address.toString()).toMatch(/^0x[0-9a-f]{64}$/)
		expect(await sponsoredFpcAddress()).toBe(address)
		expect(getContractInstanceFromInstantiationParams).toHaveBeenCalledTimes(2)
	})
})
