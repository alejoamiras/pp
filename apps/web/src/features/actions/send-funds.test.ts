import { describe, expect, test } from "vitest"
import { labelView, listFailureView } from "../../data/labels"
import { fundsOf } from "./send-funds"

const balance = { label: 7n, origin: 0 as const, balance: 50n }
const enabled = labelView(0, "ACTIVE")

describe("what a label can pay in a send", () => {
	test.each([
		["its state still being read", null, { data: [10n] }, null],
		["its notes still being read", enabled, {}, null],
		["not enabled", labelView(1, "ABSENT"), { data: [10n] }, { reason: { text: "Not enabled yet", balance: 50n } }],
		[
			"its list unchecked",
			listFailureView("LIST_TIMEOUT"),
			{ data: [10n] },
			{ reason: { text: "Allow list timed out", balance: 50n } },
		],
		["its notes unreadable", enabled, { isError: true }, { reason: { text: "Notes unreadable", balance: 50n } }],
		["no notes read yet", enabled, { data: [] }, { reason: { text: "No spendable notes read", balance: 50n } }],
		["its 8 largest notes, under its balance", enabled, { data: Array.from({ length: 9 }, () => 5n) }, { cap: 40n }],
		["notes past a balance that lags them, capped at the balance", enabled, { data: [40n, 30n] }, { cap: 50n }],
	] as const)("%s", (_, view, notes, want) => {
		const got = fundsOf({ balance, view, notes: { isError: false, ...notes } })
		expect(got).toEqual(want === null ? null : { label: 7n, origin: 0, ...want })
	})
})
