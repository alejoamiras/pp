import { describe, expect, it } from "vitest"
import { remainderProblem } from "./remainder"

describe("the canary's end state", () => {
	const ok = { bridged: 100n, burned: 70n, publicLeft: 30n, publicExpected: 30n }

	it("passes only when the burns and the public remainder make up the bridged amount, the remainder to the unit", () => {
		expect(remainderProblem(ok)).toBeUndefined()
		expect(remainderProblem({ ...ok, burned: 69n })?.code).toBe("SWEEP_INCOMPLETE")
		expect(remainderProblem({ ...ok, publicLeft: 31n, burned: 69n })?.code).toBe("PUBLIC_LEFT")
		expect(remainderProblem({ ...ok, publicLeft: 29n, burned: 71n })?.code).toBe("PUBLIC_LEFT")
	})
})
