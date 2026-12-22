import { describe, expect, it } from "vitest"
import { burnsTotal, type CanaryRun, fullRunChecks, settleChecks } from "./settles"

const [A, B, C] = ["a", "b", "c"].map((d) => `0x${d.repeat(64)}`) as [string, string, string]
const [S1, CO, OTHER, THROWAWAY] = ["a", "b", "c", "d"].map((d) => `0x${d.repeat(40)}`) as [string, string, string, string]
const failedOf = (checks: Record<string, boolean>) => Object.keys(checks).filter((k) => !checks[k])

const settle = (l2TxHash: string, amount: string) => ({
	l2TxHash,
	amount,
	s1Signer: S1,
	cosigner: CO,
	otherCheckpointSigner: OTHER,
	unregisteredSigner: THROWAWAY,
	replay: "ExitAlreadyPaid",
})
/** A run that found both tickets and settled each, co-signed by `CO` over burns whose S1 `S1` signed. */
const paid: CanaryRun = {
	code: 0,
	events: [
		{ event: "tickets", burns: `${A} ${B}` },
		{ event: "settled", l2TxHash: A },
		{ event: "settled", l2TxHash: B },
	],
	report: { exitClass: "PASS", settles: [settle(A, "1"), settle(B, "9")], balanceDelta: "10" },
}
const expected = { burns: [A, B], total: 10n, s1Signer: S1, cosigner: CO }
const withReport = (report: Record<string, unknown>): CanaryRun => ({ ...paid, report: { ...paid.report, ...report } })
const withSettle = (fields: Record<string, unknown>) => withReport({ settles: [settle(A, "1"), { ...settle(B, "9"), ...fields }] })

describe("settleChecks", () => {
	it("passes a run that settled each burn, co-signed by the stand-in asked, and paid the owner exactly the burns", () => {
		expect(failedOf(settleChecks(paid, expected))).toEqual([])
		expect(failedOf(settleChecks(paid, { ...expected, cosigner: `0x${"B".repeat(40)}` })), "a checksummed address").toEqual([])
		expect(failedOf(settleChecks(paid, { ...expected, s1Signer: CO }))).toEqual(["each burn's S1 from the stand-in that signed it"])
	})

	it("fails each check on its own mismatch", () => {
		expect(failedOf(settleChecks({ ...paid, events: paid.events.slice(0, 2) }, expected))).toEqual(["each settle printed"])
		expect(failedOf(settleChecks(withReport({ settles: [settle(A, "1")] }), expected))).toEqual(["each burn settled"])
		expect(failedOf(settleChecks(paid, { ...expected, burns: [A, B, C] }))).toEqual([
			"a ticket for each burn",
			"each burn settled",
			"each settle printed",
		])
		expect(failedOf(settleChecks(withSettle({ cosigner: S1 }), expected))).toEqual(["each settle co-signed by the stand-in asked"])
		expect(failedOf(settleChecks(withSettle({ unregisteredSigner: CO }), expected))).toEqual([
			"each rejected co-signature naming another key",
		])
		expect(failedOf(settleChecks(withSettle({ otherCheckpointSigner: undefined }), expected))).toEqual([
			"each rejected co-signature naming another key",
		])
		expect(failedOf(settleChecks(withReport({ balanceDelta: "9" }), expected))).toEqual(["the owner gained the burns' total"])
		expect(failedOf(settleChecks(paid, { ...expected, total: undefined }))).toEqual(["the owner gained the burns' total"])
		const refused: CanaryRun = { code: 1, events: paid.events.slice(0, 1), report: { exitClass: "FAILED", balanceDelta: "0" } }
		expect(failedOf(settleChecks(refused, expected))).toEqual([
			"exit 0",
			"PASS",
			"each burn settled",
			"each settle printed",
			"each burn's S1 from the stand-in that signed it",
			"each settle co-signed by the stand-in asked",
			"each rejected co-signature naming another key",
			"the owner gained the burns' total",
		])
	})

	it("sums the report's burns, and has no total for a report without them or with one unparsed", () => {
		expect(burnsTotal({ burns: [{ amount: "1" }, { amount: "9" }] })).toBe(10n)
		expect(burnsTotal({})).toBeUndefined()
		expect(burnsTotal({ burns: [{ amount: "1" }, { txHash: A }] })).toBeUndefined()
	})
})

describe("fullRunChecks", () => {
	const run = (burns: { kind: string; amount: string }[], replays: string[]): CanaryRun => ({
		...paid,
		report: { ...paid.report, burns, settles: replays.map((replay) => ({ ...settle(A, "1"), replay })) },
	})
	const both = [
		{ kind: "public", amount: "1" },
		{ kind: "ragequit", amount: "9" },
	]

	it("holds a full run's burns to the bridged amount, not its report, and wants one replay refused as a second payment", () => {
		expect(failedOf(fullRunChecks(run(both, ["Outbox__AlreadyNullified", "ExceedsReserve"]), 10n))).toEqual([])
		expect(failedOf(fullRunChecks(run(both, ["ExceedsReserve", "ExceedsReserve"]), 10n))).toEqual([
			"a replay refused as a second payment",
		])
		expect(failedOf(fullRunChecks(run(both, ["ExitAlreadyPaid"]), 11n))).toEqual(["a ragequit of the rest"])
		expect(failedOf(fullRunChecks(run([both[1] as { kind: string; amount: string }], ["ExitAlreadyPaid"]), 10n))).toEqual([
			"two burns",
			"a screened exit of one unit",
		])
	})
})
