/** vitest-ran.sh against reports shaped as vitest's JSON reporter writes them: it passes one exact clean run only. */
import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const SCRIPT = join(import.meta.dir, "vitest-ran.sh")

type File = { name: string; status: string }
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

const A = { name: "/w/packages/x/test/a.network.test.ts", status: "passed" }
const B = { name: "/w/packages/x/test/b.network.test.ts", status: "passed" }

describe("vitest-ran.sh", () => {
	test("passes exactly the named files, every test run, in any order", () => {
		expect(ran(report([A, B]), "b.network.test.ts", "a.network.test.ts")).toBe(0)
	})

	test("fails a skipped test, a test left to do and a failed one, though the exit code would pass the first two", () => {
		expect(ran(report([A, B], { numPendingTests: 1 }), "a.network.test.ts", "b.network.test.ts")).toBe(1)
		expect(ran(report([A, B], { numTodoTests: 1 }), "a.network.test.ts", "b.network.test.ts")).toBe(1)
		expect(ran(report([A, B], { numFailedTests: 1 }), "a.network.test.ts", "b.network.test.ts")).toBe(1)
	})

	test("fails a file that was skipped, deleted or added, and a glob that matched nothing", () => {
		expect(ran(report([A, { ...B, status: "skipped" }]), "a.network.test.ts", "b.network.test.ts")).toBe(1)
		expect(ran(report([A]), "a.network.test.ts", "b.network.test.ts")).toBe(1)
		expect(ran(report([A, B]), "a.network.test.ts")).toBe(1)
		expect(ran(report([]), "a.network.test.ts")).toBe(1)
	})
})
