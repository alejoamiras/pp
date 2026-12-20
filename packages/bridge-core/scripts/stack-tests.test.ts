import { describe, expect, it } from "vitest"
import { stackTestsArgv } from "./stack-tests"

const VITEST = ["bun", "--bun", "vitest", "run", "--config"]

describe("the stack suite's command", () => {
	it("boots the experimental generation around the suite on --experimental, and the default stack without it", () => {
		expect(stackTestsArgv(["--", "--experimental", "-t", "TP1 claims"], false)).toEqual(
			stackTestsArgv(["--experimental", "-t", "TP1 claims"], false),
		)
		expect(stackTestsArgv(["--experimental", "-t", "TP1 claims"], false)).toEqual([
			"bun",
			"scripts/with-stack.ts",
			"--experimental",
			`'${[...VITEST, "vitest.stack.config.ts", "-t", "TP1 claims"].join("' '")}'`,
		])
		expect(stackTestsArgv(["--", "-t", "B1"], false)).toEqual([
			"bun",
			"scripts/with-stack.ts",
			`'${[...VITEST, "vitest.stack.config.ts", "-t", "B1"].join("' '")}'`,
		])
	})

	it("runs the suite alone against an attached stack, whichever generation it is", () => {
		expect(stackTestsArgv(["--experimental", "--config", "vitest.recovery.config.ts"], true)).toEqual([
			...VITEST,
			"vitest.recovery.config.ts",
		])
	})
})
