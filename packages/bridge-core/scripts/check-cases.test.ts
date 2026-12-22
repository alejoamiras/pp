import { expect, test } from "vitest"
import { CASE_GROUPS, missingCases, SKIPS_RUN_IN, unrunTests } from "./check-cases"

const report = (...a: [string, string][]) => ({ testResults: [{ assertionResults: a.map(([title, status]) => ({ title, status })) }] })

test("a case passes only when every test carrying its id passed; skipped, todo and absent ones fail", () => {
	const r = report(["D0 the attached stack", "passed"], ["D1a second generation", "skipped"], ["D10 is not D1", "passed"])
	expect(missingCases(["D0"], [r])).toEqual([])
	expect(missingCases(["D1a", "D1b", "D1"], [r])).toEqual(["D1a: skipped", "D1b: not run", "D1: not run"])
	expect(missingCases(["L1"], [r, report(["L1 read-back failed", "todo"])])).toEqual(["L1: todo"])
})

test("the experimental stack's group needs each of its cases, TP1's three by name", () => {
	const ids = [
		"TP1 claims: a",
		"TP1 transfer: a",
		"TP1 pair: a",
		"TP2 x",
		"TP3 x",
		"TP4 x",
		"TP5 x",
		"TP6 x",
		"TP7 x",
		"AP1 x",
		"AP2 x",
		"TR6 x",
		"TP8 x",
	]
	const passed = ids.map((t): [string, string] => [t, "passed"])
	expect(missingCases(CASE_GROUPS["stack-x"], [report(...passed)])).toEqual([])
	for (const id of ids) {
		const todo = report(...passed.filter(([t]) => t !== id), [id, "todo"])
		expect(missingCases(CASE_GROUPS["stack-x"], [todo]), id).toHaveLength(1)
	}
})

test("a report fails on any test skipped or left to do, but a case the group's other job requires skipped here", () => {
	const elsewhere = CASE_GROUPS[SKIPS_RUN_IN.bridge ?? "stack-x"]
	const r = report(["OL1 opens", "passed"], ["TP7 sent after expiry", "skipped"], ["TP1 pair: two labels", "skipped"])
	expect(unrunTests([r], elsewhere)).toEqual([])
	expect(unrunTests([r])).toEqual(["TP7 sent after expiry: skipped", "TP1 pair: two labels: skipped"])
	const bad = report(["OL2 refuses", "skipped"], ["a helper with no id", "skipped"], ["TP7 sent after expiry", "todo"])
	expect(unrunTests([bad], elsewhere)).toEqual(["OL2 refuses: skipped", "a helper with no id: skipped", "TP7 sent after expiry: todo"])
	expect(CASE_GROUPS.bridge).toEqual(expect.arrayContaining(["OL1", "OL2"]))
})
