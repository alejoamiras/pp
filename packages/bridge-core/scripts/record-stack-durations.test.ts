import { describe, expect, it } from "vitest"
import { durationsOf } from "./record-stack-durations"

const result = (name: string, status: string, ms: number, tests: number) => ({
	name: `/checkout/pp/packages/bridge-core/test/integration/stack/${name}`,
	status,
	startTime: 1_000,
	endTime: 1_000 + ms,
	assertionResults: Array.from({ length: tests }, () => ({})),
})

describe("durationsOf", () => {
	it("keys each file from the suite's directory on any checkout, in seconds, across the shards' reports", () => {
		const reports = [
			{ testResults: [result("submit.stack.test.ts", "passed", 105_600, 4)] },
			{ testResults: [result("deploy.stack.test.ts", "passed", 43_700, 3)] },
		]
		expect(durationsOf(reports)).toEqual({
			"test/integration/stack/deploy.stack.test.ts": { tests: 3, seconds: 44 },
			"test/integration/stack/submit.stack.test.ts": { tests: 4, seconds: 106 },
		})
	})

	it("refuses a failed file, a file in two reports, a path outside the suite, and reports with no files", () => {
		const ok = { testResults: [result("a.stack.test.ts", "passed", 1_000, 1)] }
		expect(() => durationsOf([{ testResults: [result("a.stack.test.ts", "failed", 1_000, 1)] }])).toThrow("green run")
		expect(() => durationsOf([ok, ok])).toThrow("in two reports")
		expect(() => durationsOf([{ testResults: [{ ...result("x", "passed", 1, 1), name: "/repo/src/x.test.ts" }] }])).toThrow(
			"not a stack file",
		)
		expect(() => durationsOf([{ testResults: [] }])).toThrow("no stack files")
	})
})
