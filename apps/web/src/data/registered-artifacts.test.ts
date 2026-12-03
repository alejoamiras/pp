import { getContractClassFromArtifact } from "@aztec-labs/aztec.js/contracts"
import { labelledTokenArtifact, tokenBridgeHubArtifact } from "@pp/bridge-core/artifacts"
import { describe, expect, test } from "vitest"
import { REGISTERED } from "./registered-artifacts"

describe("the artifacts the page registers", () => {
	// Fails if the registered token still carries its source-line data, or if dropping it changed anything a
	// wallet proves or decodes with: the bytecode, the ABI, the error types, the outputs, the storage layout.
	test("register the token without its source-line data and with every other field as built", () => {
		const { token } = REGISTERED
		expect(token.fileMap).toEqual({})
		for (const f of token.functions) expect([f.name, f.debugSymbols, "debug" in f]).toEqual([f.name, "", false])
		expect(labelledTokenArtifact.functions.some((f) => f.debugSymbols !== "")).toBe(true)
		const kept = (o: object, drop: string[]) => Object.entries(o).filter(([k]) => !drop.includes(k))
		const same = (a: object, b: object, drop: string[]) => {
			const [x, y] = [kept(a, drop), kept(b, drop)]
			return x.length === y.length && x.every(([k, v], i) => y[i]?.[0] === k && y[i]?.[1] === v)
		}
		expect(same(token, labelledTokenArtifact, ["functions", "fileMap"])).toBe(true)
		expect(token.functions).toHaveLength(labelledTokenArtifact.functions.length)
		const unchanged = token.functions.filter((f, i) => same(f, labelledTokenArtifact.functions[i] ?? {}, ["debugSymbols", "debug"]))
		expect(unchanged).toHaveLength(token.functions.length)
		expect(REGISTERED.hub).toBe(tokenBridgeHubArtifact)
	})

	// Fails if the class the wallet derives from the registered token differs from the deployed one's, which
	// would leave the wallet without an artifact for the class the token runs, so every simulation would fail.
	test("leave the token's class id unchanged", async () => {
		const [lean, full] = await Promise.all([
			getContractClassFromArtifact(REGISTERED.token),
			getContractClassFromArtifact(labelledTokenArtifact),
		])
		expect(lean.id.toString()).toBe(full.id.toString())
	})
})
