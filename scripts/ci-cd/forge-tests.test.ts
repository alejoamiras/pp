import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { needsForgeBuild, unranFiles } from "./forge-tests"

const AT = join(import.meta.dir, "..", "..", "packages/testnet/src/probe.test.ts")
const needs = (source: string) =>
	needsForgeBuild(AT, `import { existsSync } from "node:fs"\nimport { describe, it } from "vitest"\n${source}`)

describe("forge-tests", () => {
	test("finds a skip on the forge build through a path, a nested declaration, an import's own declaration, any call form", () => {
		expect(needs(`it.skipIf(!existsSync("contracts/bridge/evm/out/X.sol/X.json"))("a", () => {})`)).toBe(true)
		expect(
			needs(
				`describe("a", () => {\n\tconst { out } = { out: join("contracts", "bridge", "evm", "out") }\n\tit.runIf(existsSync(out))("b", () => {})\n})`,
			),
		).toBe(true)
		// buildMismatch reads the build through creation.ts's own FORGE_OUT, not a path its text names.
		expect(
			needs(`import { buildMismatch } from "./creation"\nit.concurrent.skipIf(buildMismatch() !== undefined)("a", () => {})`),
		).toBe(true)
		expect(
			needs(`import { pidNamespace } from "@pp/run-isolation/process-group"\ndescribe.skipIf(!pidNamespace())("a", () => {})`),
		).toBe(false)
		expect(needs(`import { isAddress } from "viem"\nit.skipIf(!isAddress("0x"))("a", () => {})`)).toBe(false)
		expect(needs(`it.skipIf(!process.env.PP_ENV_INTEGRATION)("a", () => {})`)).toBe(false)
		// A data field named skip is no skip.
		expect(needs(`const o = { skip: [1] }\no.skip = []\nit.skipIf(!process.env.X)("a", () => {})`)).toBe(false)
	})

	test("refuses a skip it cannot read, and an import of this repository it cannot resolve", () => {
		expect(() => needs(`it("a", (ctx) => {\n\tctx.skip()\n})`)).toThrow(/probe\.test\.ts: a `\.skip`/)
		expect(() => needs(`it.skip("a", () => {})`)).toThrow(/\.skip`/)
		expect(() => needs(`it.skip.each([1])("a", () => {})`)).toThrow(/\.skip`/)
		expect(() => needs(`import { forgeArtifact } from "@pp/testnet/creation"\nit.skipIf(!forgeArtifact("X"))("a", () => {})`)).toThrow(
			/cannot resolve @pp\/testnet\/creation/,
		)
		expect(() => needs(`import { gone } from "./no-such"\nit.skipIf(!gone())("a", () => {})`)).toThrow(/cannot resolve \.\/no-such/)
	})

	test("a derived file counts only when the report shows it run with every test passed", () => {
		const file = (name: string, ...status: string[]) => ({
			name,
			assertionResults: status.map((st, i) => ({ title: `t${i}`, status: st })),
		})
		const report = {
			testResults: [file("/w/packages/testnet/src/a.test.ts", "passed"), file("/w/packages/testnet/src/b.test.ts", "skipped")],
		}
		expect(unranFiles(report, "packages/testnet", ["src/a.test.ts"])).toEqual([])
		expect(unranFiles(report, "packages/testnet", ["src/a.test.ts", "src/b.test.ts", "src/c.test.ts"])).toEqual([
			"packages/testnet/src/b.test.ts: t0: skipped",
			"packages/testnet/src/c.test.ts: not run",
		])
		expect(unranFiles({ testResults: [file("/w/packages/testnet/src/a.test.ts")] }, "packages/testnet", ["src/a.test.ts"])).toEqual([
			"packages/testnet/src/a.test.ts: not run",
		])
	})
})
