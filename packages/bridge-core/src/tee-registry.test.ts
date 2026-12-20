import type { Address } from "viem"
import { describe, expect, it } from "vitest"
import { registeredTee, type TeeRegistryReader } from "./tee-registry"

const REGISTRY = "0x00000000000000000000000000000000000000e1" as Address
const [GONE, HELD] = ["0x00000000000000000000000000000000000000a1", "0x00000000000000000000000000000000000000a2"] as Address[]

/** A registry that logged `logged` and holds `held`; records each read's registry. */
const reader = (logged: Address[], held: Address[], seen: string[] = []) =>
	({
		getContractEvents: async (q: { address: Address; eventName: string; fromBlock: bigint }) => {
			seen.push(`${q.eventName}@${q.address}from${q.fromBlock}`)
			return logged.map((tee) => ({ args: { tee } }))
		},
		readContract: async (q: { address: Address; functionName: string; args: [Address] }) => {
			seen.push(`${q.functionName}@${q.address}`)
			return held.includes(q.args[0])
		},
	}) as unknown as TeeRegistryReader

describe("registeredTee", () => {
	it("returns the first logged key the registry still holds, and refuses a registry that logged none or holds none", async () => {
		const seen: string[] = []
		expect(await registeredTee(reader([GONE, HELD], [HELD], seen), REGISTRY)).toBe(HELD)
		expect(seen).toEqual([`TEEAdded@${REGISTRY}from0`, `isTeeRegistered@${REGISTRY}`, `isTeeRegistered@${REGISTRY}`])
		const none = /registry 0x0+e1 holds no registered key/
		await expect(registeredTee(reader([], []), REGISTRY)).rejects.toThrow(none)
		await expect(registeredTee(reader([GONE], []), REGISTRY)).rejects.toThrow(none)
	})
})
