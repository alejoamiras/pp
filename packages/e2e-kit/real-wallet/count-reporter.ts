/**
 * Prints exactly one line, which the nightly suite parses at the same total: `real-wallet: <total>/<total>
 * passed as expected` when the count is the total, else `real-wallet: N passed, expected <total>`, so a
 * mismatch never reads as expected. A test counts only when it was expected to pass and did: a skip, a `test.fail()`,
 * a flaky retry or a `--repeat-each` copy never reaches the total. The total is constant, so a run
 * of fewer tests can only print fewer.
 */
import type { FullResult, Reporter, TestCase, TestResult } from "@playwright/test/reporter"

export const REAL_WALLET_TESTS = 8

export default class CountReporter implements Reporter {
	private readonly passed = new Set<string>()
	private readonly failed = new Set<string>()

	onTestEnd(test: TestCase, result: TestResult): void {
		const first = result.retry === 0 && test.repeatEachIndex === 0
		if (result.status === "passed" && test.expectedStatus === "passed" && first) this.passed.add(test.id)
		else this.failed.add(test.id)
	}

	onEnd(_result: FullResult): void {
		const n = [...this.passed].filter((id) => !this.failed.has(id)).length
		const total = REAL_WALLET_TESTS
		console.log(n === total ? `real-wallet: ${n}/${total} passed as expected` : `real-wallet: ${n} passed, expected ${total}`)
	}

	printsToStdio(): boolean {
		return false
	}
}
