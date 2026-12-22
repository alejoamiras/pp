import { describe, expect, it } from "vitest"
import { remainderProblem } from "./remainder"

describe("the canary's end state", () => {
	const ok = { bridged: 100n, burned: 100n, publicLeft: 0n }

	it("passes only when the burns carry the bridged amount to the unit and nothing is public", () => {
		expect(remainderProblem(ok)).toBeUndefined()
		expect(remainderProblem({ ...ok, burned: 99n })?.code).toBe("BURNS_INCOMPLETE")
		expect(remainderProblem({ ...ok, publicLeft: 1n })?.code).toBe("PUBLIC_LEFT")
	})
})
