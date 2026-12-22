import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { needsForgeBuild } from "./forge-tests"

const AT = join(import.meta.dir, "..", "..", "packages/testnet/src/probe.test.ts")
const needs = (source: string) => needsForgeBuild(AT, `import { existsSync } from "node:fs"\nimport { it } from "vitest"\n${source}`)

describe("forge-tests", () => {
	test("finds a skip on the forge build through a path, a declaration or a relative import, and reads a workspace import", () => {
		expect(needs(`it.skipIf(!existsSync("contracts/bridge/evm/out/X.sol/X.json"))("a", () => {})`)).toBe(true)
		expect(
			needs(
				`const OUT = join(ROOT, "contracts", "bridge", "evm", "out")\nconst have = () => existsSync(OUT)\nit.runIf(have())("a", () => {})`,
			),
		).toBe(true)
		expect(needs(`import { forgeArtifact } from "./creation"\nit.skipIf(!existsSync(forgeArtifact("X")))("a", () => {})`)).toBe(true)
		expect(
			needs(`import { pidNamespace } from "@pp/run-isolation/process-group"\ndescribe.skipIf(!pidNamespace())("a", () => {})`),
		).toBe(false)
		expect(needs(`it.skipIf(!process.env.PP_ENV_INTEGRATION)("a", () => {})`)).toBe(false)
	})

	test("refuses a condition that reaches a package whose module it does not read", () => {
		expect(() => needs(`import { have } from "some-package"\nit.skipIf(!have())("a", () => {})`)).toThrow(/from some-package/)
		expect(() => needs(`import { forgeArtifact } from "@pp/testnet/creation"\nit.skipIf(!forgeArtifact("X"))("a", () => {})`)).toThrow(
			/from @pp\/testnet\/creation/,
		)
	})
})
