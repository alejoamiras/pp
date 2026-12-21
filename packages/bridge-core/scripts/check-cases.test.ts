import { expect, test } from "vitest"
import { CASE_GROUPS, missingCases } from "./check-cases"

const report = (...a: [string, string][]) => ({ testResults: [{ assertionResults: a.map(([title, status]) => ({ title, status })) }] })

test("a case passes only when every test carrying its id passed; skipped, todo and absent ones fail", () => {
	const r = report(["D0 the attached stack", "passed"], ["D1a second generation", "skipped"], ["D10 is not D1", "passed"])
	expect(missingCases(["D0"], [r])).toEqual([])
	expect(missingCases(["D1a", "D1b", "D1"], [r])).toEqual(["D1a: skipped", "D1b: not run", "D1: not run"])
	expect(missingCases(["L1"], [r, report(["L1 read-back failed", "todo"])])).toEqual(["L1: todo"])
})

test("the experimental stack's group passes on TP1's claims case while TP1's transfer case is a todo", () => {
	const passed = ["TP1 claims: two notes", "TP3 x", "TP4 x", "TP5 x", "TP6 x", "AP1 x", "AP2 x", "SK1 x", "TR6 x", "TP8 x"].map(
		(t): [string, string] => [t, "passed"],
	)
	const r = report(...passed, ["TP1 transfer and a two-label exit", "todo"])
	expect(missingCases(CASE_GROUPS["stack-x"], [r])).toEqual([])
})
