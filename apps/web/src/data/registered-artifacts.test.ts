import { getContractClassFromArtifact } from "@aztec-labs/aztec.js/contracts"
import { labelledTokenArtifact, tokenBridgeHubArtifact } from "@pp/bridge-core/artifacts"
import { describe, expect, test } from "vitest"
import { REGISTERED } from "./registered-artifacts"

describe("the artifacts the page registers", () => {
	// Fails if an extension wallet's token still carries its source-line data, or if dropping it changed
	// anything a wallet proves or decodes with (bytecode, ABI, error types, outputs, storage layout), or if a
	// web wallet stops getting every artifact as built.
	test("register the token without its source-line data with an extension wallet, and as built with a web wallet", () => {
		const { token } = REGISTERED.extension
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
		const asBuilt = [REGISTERED.extension.hub, REGISTERED.web.hub, REGISTERED.web.token]
		expect(asBuilt.map((a, i) => a === [tokenBridgeHubArtifact, tokenBridgeHubArtifact, labelledTokenArtifact][i])).toEqual([
			true,
			true,
			true,
		])
	})

	// Fails if the class the wallet derives from an extension wallet's token differs from the deployed one's,
	// which would leave the wallet without an artifact for the class the token runs, so every simulation would fail.
	test("leave the token's class id unchanged", async () => {
		const [lean, full] = await Promise.all([
			getContractClassFromArtifact(REGISTERED.extension.token),
			getContractClassFromArtifact(labelledTokenArtifact),
		])
		expect(lean.id.toString()).toBe(full.id.toString())
	})
})
