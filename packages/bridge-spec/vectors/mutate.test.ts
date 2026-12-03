import { spawnSync } from "node:child_process"
import { mkdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { PKG, runVitest, verifyMutant } from "./mutate"

const FIXTURES = join(PKG, "vectors", "fixtures")
const DIR = join(PKG, "vectors", ".mutated", `test-${process.pid}-${Date.now()}`)

afterAll(() => rmSync(DIR, { recursive: true, force: true }))

type JsonReport = { testResults: { assertionResults: { failureMessages: string[] }[] }[] }

describe("the TS suite's failure text", () => {
	it("names the flipped row when Bun wrote the error's stack without its message", { timeout: 120_000 }, () => {
		mkdirSync(DIR, { recursive: true })
		// The reading mutate.ts left: vitest's JSON report, whose failure text is the error's stack.
		const json = join(DIR, "stack-first.json")
		spawnSync("bun", ["--bun", "vitest", "run", "stack-lost.probe.ts", "--reporter=json", `--outputFile=${json}`], {
			cwd: FIXTURES,
			encoding: "utf8",
		})
		const report = JSON.parse(readFileSync(json, "utf8")) as JsonReport
		const stackFirst = report.testResults[0]?.assertionResults[0]?.failureMessages.join("\n")
		expect(stackFirst, "the probe's stack must still lack the row, or this test proves nothing").toMatch(/^Error\n/)
		expect(stackFirst).not.toContain("out[1]")

		const outcome = runVitest(FIXTURES, ["stack-lost.probe.ts"], {}, DIR)
		expect(outcome.error).toBeUndefined()
		expect(verifyMutant([{ section: "out", index: 1 }], outcome, outcome)).toEqual([])
	})
})
