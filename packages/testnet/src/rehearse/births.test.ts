import { expect, it } from "vitest"
import type { LogCount } from "../watch"
import { birthChecks } from "./births"

const n = (count: bigint): LogCount => ({ kind: "counted", count })
const tip = { shields: n(2n), payments: n(1n) }
const before = { shields: n(1n), payments: n(0n) }

it("passes two shields and a payment at the tip and one shield before the second, and names a fourth birth's gap", () => {
	expect(birthChecks(tip, before, 9)).toBe("4 births declared, 2 shields and 1 request payments landed")
	expect(() => birthChecks({ ...tip, payments: n(0n) }, before, 9)).toThrow("at the tip: 2 shields and 0 payments, not 2 and 1")
	expect(() => birthChecks(tip, { ...before, shields: n(2n) }, 9)).toThrow("before the second shield: 2 shields and 0 payments")
	const lost: LogCount = { kind: "indeterminate", reason: "block 3 is gone" }
	expect(() => birthChecks({ ...tip, shields: lost }, before, 9)).toThrow("indeterminate: block 3 is gone")
})
