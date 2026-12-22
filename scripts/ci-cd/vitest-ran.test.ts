/** vitest-ran.sh against reports shaped as vitest's JSON reporter writes them: it passes one exact clean run only. */
import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const SCRIPT = join(import.meta.dir, "vitest-ran.sh")

type File = { name: string; status: string; assertionResults: { status: string }[] }
function report(files: File[], counts: Partial<Record<"numFailedTests" | "numPendingTests" | "numTodoTests", number>> = {}) {
	const failed = counts.numFailedTests ?? 0
	return { success: failed === 0, numFailedTests: failed, numPendingTests: 0, numTodoTests: 0, ...counts, testResults: files }
}

function ran(r: object, ...files: string[]): number {
	const dir = mkdtempSync(join(tmpdir(), "vitest-ran-"))
	try {
		const at = join(dir, "report.json")
		writeFileSync(at, JSON.stringify(r))
		return Bun.spawnSync(["bash", SCRIPT, at, ...files], { stdout: "pipe", stderr: "pipe" }).exitCode
	} finally {
		rmSync(dir, { recursive: true })
	}
}

const ok = [{ status: "passed" }]
const A = { name: "/w/packages/x/test/a.network.test.ts", status: "passed", assertionResults: ok }
const B = { name: "/w/packages/x/test/b.network.test.ts", status: "passed", assertionResults: ok }
const a = "test/a.network.test.ts"
const b = "test/b.network.test.ts"

describe("vitest-ran.sh", () => {
	test("passes exactly the named files, every test run, in any order", () => {
		expect(ran(report([A, B]), b, a)).toBe(0)
	})

	test("fails a skipped test, a test left to do and a failed one, though the exit code would pass the first two", () => {
		expect(ran(report([A, B], { numPendingTests: 1 }), a, b)).toBe(1)
		expect(ran(report([A, B], { numTodoTests: 1 }), a, b)).toBe(1)
		expect(ran(report([A, B], { numFailedTests: 1 }), a, b)).toBe(1)
	})

	test("fails a file that was skipped, deleted or added, and a glob that matched nothing", () => {
		expect(ran(report([A, { ...B, status: "skipped" }]), a, b)).toBe(1)
		expect(ran(report([A]), a, b)).toBe(1)
		expect(ran(report([A, B]), a)).toBe(1)
		expect(ran(report([]), a)).toBe(1)
	})

	test("fails a file that only ends like a named one, and a file that passed with no test", () => {
		expect(ran(report([{ ...A, name: "/w/packages/x/test/fixtures/a.network.test.ts" }, B]), a, b)).toBe(1)
		expect(ran(report([{ ...A, assertionResults: [] }, B]), a, b)).toBe(1)
		expect(ran(report([A, { ...B, assertionResults: [{ status: "skipped" }] }]), a, b)).toBe(1)
	})
})
