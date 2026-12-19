import { describe, expect, it, vi } from "vitest"
import { SYNTHETIC_CORE as CORE, privateLog, settleWorld } from "../fixtures/synthetic"
import { oneS1 } from "./s1"

const decodes = vi.hoisted(() => ({ calls: 0 }))
vi.mock("@pp/bridge-spec/aztec/da", async (original) => {
	const da = await original<typeof import("@pp/bridge-spec/aztec/da")>()
	return {
		...da,
		decodeValidityLogsV1: (...args: Parameters<typeof da.decodeValidityLogsV1>) => {
			decodes.calls++
			return da.decodeValidityLogsV1(...args)
		},
	}
})

describe("oneS1", () => {
	it("tries only the split the headers' chunk counts name, however many logs a hostile transaction carries", async () => {
		const { validityLogsV1, validitySiloedTagV1 } = await import("@pp/bridge-spec/aztec/da")
		const { VALIDITY_V1 } = await import("@pp/bridge-spec/aztec/validity")
		const { s1 } = await settleWorld(CORE)
		const tag = await validitySiloedTagV1(CORE.token)
		const complete = (await validityLogsV1(s1)).map((l) => [tag, ...l.slice(1)])
		// A complete S1, then headers that each claim a full chunk run, up to a transaction's 64 private logs.
		const stray = Array.from({ length: 64 - complete.length }, () => [tag, BigInt(VALIDITY_V1), 15n, 0n, 0n])
		decodes.calls = 0
		expect(await oneS1([...complete, ...stray].map(privateLog), CORE.token)).toEqual({ problem: "malformed" })
		expect(decodes.calls).toBeLessThanOrEqual(3)
	})
})
