import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, test } from "vitest"
import { drift, type Gates, overBudget, TARGETS } from "../scripts/gates"

const bench = (name: string): Gates => JSON.parse(readFileSync(join(import.meta.dirname, "../bench", name), "utf8")) as Gates

describe("gate budgets", () => {
	test.each(TARGETS.map((t) => [t.gates, t.budget]))("every function in %s has a budget in %s and stays within it", (gates, budget) => {
		expect(overBudget(bench(gates), bench(budget))).toEqual([])
	})

	test("the checks report what they should", () => {
		expect(overBudget({ f: 11 }, { f: 10 })).toEqual(["f: 11 gates, budget 10"])
		expect(overBudget({ f: 1 }, {})).toEqual(["f: no budget"])
		expect(overBudget({}, { f: 1 })).toEqual(["f: budgeted, not measured"])
		expect(drift({ f: 1 }, { g: 1 })).toHaveLength(2)
		expect(drift({ f: 1 }, { f: 1 })).toEqual([])
		// A function named like an Object.prototype member gets no inherited budget or count.
		expect(overBudget({ constructor: 5, toString: 5 }, {})).toEqual(["constructor: no budget", "toString: no budget"])
		expect(overBudget({}, { constructor: 5 })).toEqual(["constructor: budgeted, not measured"])
		expect(drift({}, { constructor: 5 })).toEqual(["constructor: committed 5, measured none"])
		// A budget that is not a count is reported, never compared.
		expect(overBudget({ f: 20_000 }, JSON.parse('{"f": "19,000"}'))).toEqual(['f: budget "19,000" is not a positive whole number'])
		expect(overBudget({ f: 20_000 }, { f: 0 })).toEqual(["f: budget 0 is not a positive whole number"])
	})
})
