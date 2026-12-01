import type { FullResult, TestCase, TestResult } from "@playwright/test/reporter"
import { describe, expect, it, vi } from "vitest"
import CountReporter, { REAL_WALLET_TESTS } from "./count-reporter"

const tc = (id: string, expectedStatus: TestCase["expectedStatus"] = "passed") => ({ id, expectedStatus, repeatEachIndex: 0 }) as TestCase
const res = (status: TestResult["status"], retry = 0) => ({ status, retry }) as TestResult

function printed(feed: (r: CountReporter) => void): string[] {
	const r = new CountReporter()
	const log = vi.spyOn(console, "log").mockImplementation(() => {})
	feed(r)
	r.onEnd({} as FullResult)
	const lines = log.mock.calls.map((c) => String(c[0]))
	log.mockRestore()
	return lines
}

describe("count reporter", () => {
	it("prints one line counting only tests expected to pass that passed on their first try", () => {
		const lines = printed((r) => {
			r.onTestEnd(tc("boot"), res("passed"))
			r.onTestEnd(tc("connects"), res("skipped"))
			r.onTestEnd(tc("claims"), res("failed"))
			r.onTestEnd(tc("claims"), res("passed", 1))
			r.onTestEnd(tc("marked-to-fail", "failed"), res("failed"))
		})
		expect(lines).toEqual([`real-wallet: 1 passed, expected ${REAL_WALLET_TESTS}`])
	})

	it("says as expected only at the total, and names a count above it plainly", () => {
		const passing = (n: number) => (r: CountReporter) => {
			for (let i = 0; i < n; i++) r.onTestEnd(tc(`t${i}`), res("passed"))
		}
		expect(printed(passing(REAL_WALLET_TESTS))).toEqual([`real-wallet: ${REAL_WALLET_TESTS}/${REAL_WALLET_TESTS} passed as expected`])
		expect(printed(passing(REAL_WALLET_TESTS + 1))).toEqual([
			`real-wallet: ${REAL_WALLET_TESTS + 1} passed, expected ${REAL_WALLET_TESTS}`,
		])
	})

	it("counts one test repeated with --repeat-each once", () => {
		const repeat = (id: string, repeatEachIndex: number) => ({ id, expectedStatus: "passed", repeatEachIndex }) as TestCase
		const lines = printed((r) => {
			for (const i of [0, 1, 2]) r.onTestEnd(repeat(`boot-${i}`, i), res("passed"))
		})
		expect(lines).toEqual([`real-wallet: 1 passed, expected ${REAL_WALLET_TESTS}`])
	})
})
