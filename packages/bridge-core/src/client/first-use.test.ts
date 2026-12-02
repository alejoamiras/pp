import { EventSelector } from "@aztec-labs/stdlib/abi"
import { getContractClassFromArtifact, getContractInstanceFromInstantiationParams } from "@aztec-labs/stdlib/contract"
import vectors from "@pp/bridge-spec/vectors/v1.json" with { type: "json" }
import { getAddress, toHex } from "viem"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { DEPLOYMENT } from "../test/client-fakes"
import type { ClientDeployment } from "./deployment"
import { exitPrivatePayload } from "./exit-private"
import { ticketEvents } from "./exits-chain"
import { sponsoredFpcAddress } from "./payload"

// Each value is computed once per process, so this file owns the first computation of each.
vi.mock("@aztec-labs/stdlib/contract", async (actual) => {
	const m = await actual<typeof import("@aztec-labs/stdlib/contract")>()
	return {
		...m,
		getContractClassFromArtifact: vi.fn(m.getContractClassFromArtifact),
		getContractInstanceFromInstantiationParams: vi.fn(m.getContractInstanceFromInstantiationParams),
	}
})

const backendDown = () => new Error("the hashing backend failed to start")

describe("values computed once per process", () => {
	it("computes the ticket events again after a first computation that failed, then keeps them", async () => {
		const select = vi.spyOn(EventSelector, "fromSignature").mockRejectedValueOnce(backendDown())
		onTestFinished(() => select.mockRestore())
		await expect(ticketEvents()).rejects.toThrow("the hashing backend failed to start")
		const events = await ticketEvents()
		expect(Object.keys(events).sort()).toEqual(["public", "ragequit"])
		expect(await ticketEvents()).toBe(events)
	})

	it("derives the SponsoredFPC's address again after a first derivation that failed, then keeps it", async () => {
		vi.mocked(getContractInstanceFromInstantiationParams).mockRejectedValueOnce(backendDown())
		await expect(sponsoredFpcAddress()).rejects.toThrow("the hashing backend failed to start")
		const address = await sponsoredFpcAddress()
		expect(address.toString()).toMatch(/^0x[0-9a-f]{64}$/)
		expect(await sponsoredFpcAddress()).toBe(address)
		expect(getContractInstanceFromInstantiationParams).toHaveBeenCalledTimes(2)
	})

	it("computes the private exit's committed classes again after a first computation that failed, then keeps them", async () => {
		vi.mocked(getContractClassFromArtifact).mockRejectedValueOnce(backendDown())
		// Every instance at a class no artifact has, so a computed pair refuses the hub.
		const node = {
			getContract: async (address: unknown) => ({ address, currentContractClassId: { toString: () => "0x01" } }) as never,
			getPublicStorageAt: async () => {
				throw new Error("unreached")
			},
		}
		const out = vectors.out[0]!
		const request = {
			payee: getAddress(out.payee),
			amount: BigInt(out.amount),
			label: 1n,
			path: { index: 1, depth: 1, siblings: Array(19).fill(0n) },
		}
		const deployment: ClientDeployment = {
			...DEPLOYMENT,
			token: toHex(7n, { size: 32 }),
			outbox: "0x00000000000000000000000000000000000000b4",
		}
		const exit = () => exitPrivatePayload({ deployment, node }, request)
		await expect(exit()).rejects.toMatchObject({ code: "RPC_FAILED" })
		await expect(exit()).rejects.toMatchObject({ code: "STAGE_UNSUPPORTED", source: "HubClass" })
		await expect(exit()).rejects.toMatchObject({ code: "STAGE_UNSUPPORTED", source: "HubClass" })
		// The failed attempt, then the hub's and the token's once.
		expect(getContractClassFromArtifact).toHaveBeenCalledTimes(3)
	})
})
