import { describe, expect, it } from "vitest"
import { remainderProblem } from "./remainder"

describe("the canary's end state", () => {
	it("passes only when the burns carry the bridged amount to the unit", () => {
		expect(remainderProblem({ bridged: 100n, burned: 100n })).toBeUndefined()
		expect(remainderProblem({ bridged: 100n, burned: 99n })?.code).toBe("BURNS_INCOMPLETE")
	})
})
