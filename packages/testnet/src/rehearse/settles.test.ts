import { describe, expect, it } from "vitest"
import { type CanaryRun, settleChecks } from "./settles"

const [A, B, C] = ["a", "b", "c"].map((d) => `0x${d.repeat(64)}`) as [string, string, string]
const failedOf = (checks: Record<string, boolean>) => Object.keys(checks).filter((k) => !checks[k])
const tickets = (...hashes: string[]) => ({ event: "tickets", burns: hashes.join(" ") })

/** A run that found both tickets, reached its settle step and stopped there without a cosigner, listing both burns. */
const refused: CanaryRun = {
	code: 1,
	events: [tickets(A, B), { event: "unsettled", burns: `${A} ${B}` }],
	report: { exitClass: "FAILED", errorClass: "COSIGNER_MISSING", steps: { epochProof: 9, settle: 0 }, unsettled: [A, B] },
}
const paid: CanaryRun = {
	code: 0,
	events: [tickets(A, B), { event: "settled", l2TxHash: A }, { event: "settled", l2TxHash: B }],
	report: { exitClass: "PASS", settles: [{ l2TxHash: A }, { l2TxHash: B }] },
}
const withReport = (run: CanaryRun, report: Record<string, unknown>): CanaryRun => ({ ...run, report: { ...run.report, ...report } })

describe("settleChecks", () => {
	it("without a cosigner, passes only a run stopped at its settle by COSIGNER_MISSING after a ticket for each burn, settling none", () => {
		expect(failedOf(settleChecks(refused, [A, B], false))).toEqual([])
		expect(failedOf(settleChecks(withReport(refused, { errorClass: "REVERTED" }), [A, B], false))).toEqual([
			"error class COSIGNER_MISSING",
		])
		expect(failedOf(settleChecks(withReport(refused, { steps: { epochProof: 9 } }), [A, B], false))).toEqual(["its settle step ran"])
		expect(failedOf(settleChecks(withReport(refused, { unsettled: [A] }), [A, B], false))).toEqual(["each burn listed unsettled"])
		const unprinted = { ...refused, events: refused.events.slice(0, 1) }
		expect(failedOf(settleChecks(unprinted, [A, B], false))).toEqual(["each burn listed unsettled"])
		const printedSettle = { ...refused, events: [...refused.events, { event: "settled", l2TxHash: A }] }
		expect(failedOf(settleChecks(printedSettle, [A, B], false))).toEqual(["nothing settled"])
		const partial = { ...refused, events: [tickets(A), ...refused.events.slice(1)] }
		expect(failedOf(settleChecks(partial, [A, B], false))).toEqual(["a ticket for each burn"])
		expect(failedOf(settleChecks(paid, [A, B], false))).toEqual([
			"exit 1",
			"error class COSIGNER_MISSING",
			"its settle step ran",
			"nothing settled",
			"each burn listed unsettled",
		])
		expect(failedOf(settleChecks({ ...refused, events: [], report: { ...refused.report, unsettled: [] } }, [], false))).toEqual([
			"a burn",
		])
	})

	it("with a cosigner, passes only a run that settled each burn in its report and its output", () => {
		expect(failedOf(settleChecks(paid, [A, B], true))).toEqual([])
		const printedOne = { ...paid, events: paid.events.slice(0, 2) }
		expect(failedOf(settleChecks(printedOne, [A, B], true))).toEqual(["each burn settled"])
		expect(failedOf(settleChecks(withReport(paid, { settles: [{ l2TxHash: A }] }), [A, B], true))).toEqual(["each burn settled"])
		expect(failedOf(settleChecks(paid, [A, B, C], true))).toEqual(["a ticket for each burn", "each burn settled"])
		expect(failedOf(settleChecks(refused, [A, B], true))).toEqual(["exit 0", "PASS", "each burn settled"])
	})
})
