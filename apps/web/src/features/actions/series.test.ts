import { describe, expect, test, vi } from "vitest"
import type { AztecAddress } from "../../data/stack-types"
import { type StepResult, sendChanges, sendStep, seriesEnd, stepsOf } from "./series"

const FROM = `0x${"01".repeat(32)}` as AztecAddress
const TO = `0x${"02".repeat(32)}` as AztecAddress
const steps = stepsOf(
	[
		[
			{ label: 1n, amount: 30n },
			{ label: 2n, amount: 20n },
		],
		[{ label: 3n, amount: 5n }],
	],
	sendChanges(FROM, TO),
)
const landed = (read = true): StepResult => ({ kind: "landed", read })
const failed = (code: "WALLET_REJECTED" | "TX_REVERTED" | "TX_UNCONFIRMED" | "TX_DROPPED" | "UNKNOWN"): StepResult => ({
	kind: "failed",
	code,
})

describe("how a send ends", () => {
	test("each step moves its labels on this page, and a send to the same account moves none", () => {
		expect(steps.map((s) => [s.amount, s.changes.map((c) => c.kind === "label" && [c.label, c.delta])])).toEqual([
			[
				50n,
				[
					[1n, -30n],
					[2n, -20n],
				],
			],
			[5n, [[3n, -5n]]],
		])
		expect(stepsOf([[{ label: 1n, amount: 1n }]], sendChanges(FROM, FROM))[0]?.changes).toEqual([])
	})

	test.each([
		["all landed and read", [landed(), landed()], { kind: "done", read: true }],
		["all landed, the last unread", [landed(), landed(false)], { kind: "done", read: false }],
		["the first refused", [failed("WALLET_REJECTED")], { kind: "failed" }],
		["the first may have landed", [failed("UNKNOWN")], { kind: "held", landed: 0, sent: 0n }],
		["landed unread with more to go", [landed(false)], { kind: "paused", landed: 1, sent: 50n, rest: 5n }],
		["landed, then refused", [landed(), failed("WALLET_REJECTED")], { kind: "partial", sent: 50n, rest: 5n, stopped: false }],
		["landed, then reverted", [landed(), failed("TX_REVERTED")], { kind: "partial", sent: 50n, rest: 5n, stopped: false }],
		["landed, then stopped", [landed(), { kind: "stopped" }], { kind: "partial", rest: 5n, failure: null, stopped: true }],
		// Only a later read can end a series on a landed, read step with more to go: a reverted step read included.
		[
			"the last landed later, read, with more never sent",
			[landed()],
			{ kind: "partial", landed: 1, sent: 50n, rest: 5n, failure: null, stopped: false },
		],
		["landed, then dropped", [landed(), failed("TX_DROPPED")], { kind: "held", landed: 1, sent: 50n }],
		["landed, then unconfirmed", [landed(), failed("TX_UNCONFIRMED")], { kind: "held", landed: 1 }],
	] as const)("%s", (_, results, want) => {
		expect(seriesEnd(steps, results)).toMatchObject(want)
	})
})

describe("one step's transaction", () => {
	// The planner never makes such an amount; the single entry would read the path and notes before refusing 2^128,
	// and let 0 through to the wallet.
	test.each([
		["0", 0n],
		["2^128", 1n << 128n],
	])("refuses one label's amount of %s before either entry is called", async (_, amount) => {
		const port = { transferPrivate: vi.fn(), transferBatch: vi.fn() }
		const on = { epoch: 1, handoff: () => {}, live: () => true }
		await expect(sendStep(port, FROM, TO, [{ label: 3n, amount }], on)).rejects.toBeInstanceOf(RangeError)
		expect([port.transferPrivate, port.transferBatch].map((f) => f.mock.calls.length)).toEqual([0, 0])
	})
})
