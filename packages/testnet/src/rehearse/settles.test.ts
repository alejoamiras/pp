import { describe, expect, it } from "vitest"
import { type CanaryRun, settleChecks } from "./settles"

const [A, B] = [`0x${"a".repeat(64)}`, `0x${"b".repeat(64)}`]
const failedOf = (checks: Record<string, boolean>) => Object.keys(checks).filter((k) => !checks[k])

/** A run that reached its settle step and stopped there without a cosigner, listing both burns. */
const refused: CanaryRun = {
	code: 1,
	events: [{ event: "unsettled", burns: `${A} ${B}` }],
	report: { exitClass: "FAILED", errorClass: "COSIGNER_MISSING", steps: { epochProof: 9, settle: 0 }, unsettled: [A, B] },
}
const paid: CanaryRun = {
	code: 0,
	events: [{ event: "settled", l2TxHash: A }],
	report: { exitClass: "PASS", settles: [{ l2TxHash: A }, { l2TxHash: B }] },
}

describe("settleChecks", () => {
	it("without a cosigner, passes only a run stopped at its settle by COSIGNER_MISSING that settled none and listed each burn", () => {
		expect(failedOf(settleChecks(refused, [A, B], false))).toEqual([])
		const other = { ...refused, report: { ...refused.report, errorClass: "REVERTED" } }
		const early = { ...refused, report: { ...refused.report, steps: { epochProof: 9 } } }
		const short = { ...refused, report: { ...refused.report, unsettled: [A] } }
		expect(failedOf(settleChecks(other, [A, B], false))).toEqual(["error class COSIGNER_MISSING"])
		expect(failedOf(settleChecks(early, [A, B], false))).toEqual(["its settle step ran"])
		expect(failedOf(settleChecks(short, [A, B], false))).toEqual(["each burn listed unsettled"])
		expect(failedOf(settleChecks(paid, [A, B], false))).toEqual([
			"exit 1",
			"error class COSIGNER_MISSING",
			"its settle step ran",
			"nothing settled",
			"each burn listed unsettled",
		])
		expect(failedOf(settleChecks({ ...refused, report: { ...refused.report, unsettled: [] } }, [], false))).toEqual(["a burn"])
	})

	it("with a cosigner, passes only a run that settled each burn", () => {
		expect(failedOf(settleChecks(paid, [A, B], true))).toEqual([])
		expect(failedOf(settleChecks(paid, [A, B, `0x${"c".repeat(64)}`], true))).toEqual(["each burn settled"])
		expect(failedOf(settleChecks(refused, [A, B], true))).toEqual(["exit 0", "PASS", "each burn settled"])
	})
})
