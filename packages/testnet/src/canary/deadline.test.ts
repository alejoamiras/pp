import { describe, expect, it } from "vitest"
import {
	BRIDGE_TO_BURNS_MS,
	BURN_MS,
	capped,
	epochProofDeadline,
	gateBridge,
	gateBurns,
	RUN_MIN_LEFT_MS,
	refuseShortBridge,
	refuseShortStart,
	SETTLE_MIN_LEFT_MS,
	SETTLE_RESERVE_MS,
} from "./deadline"

const NOW = 1_000_000_000
const MIN = 60_000

describe("--until", () => {
	it("caps a wait at the time left, and leaves it whole without --until", () => {
		expect(capped(undefined, 20 * MIN, NOW)).toBe(20 * MIN)
		expect(capped(NOW + 7 * MIN, 20 * MIN, NOW)).toBe(7 * MIN)
		expect(capped(NOW + 30 * MIN, 20 * MIN, NOW)).toBe(20 * MIN)
		expect(capped(NOW - MIN, 20 * MIN, NOW)).toBe(0)
	})

	it("lets the epoch-proof wait run past its own budget to the time left less what the settles need", () => {
		expect(epochProofDeadline(undefined, 75 * MIN, NOW)).toBe(NOW + 75 * MIN)
		expect(epochProofDeadline(NOW + 150 * MIN, 75 * MIN, NOW)).toBe(NOW + 150 * MIN - SETTLE_RESERVE_MS)
	})

	it("refuses a start with less than its minimum left, before anything else", () => {
		expect(() => refuseShortStart(undefined, "run", NOW)).not.toThrow()
		expect(() => refuseShortStart(NOW + RUN_MIN_LEFT_MS, "run", NOW)).not.toThrow()
		expect(() => refuseShortStart(NOW + RUN_MIN_LEFT_MS - 1, "run", NOW)).toThrow(
			expect.objectContaining({ name: "GuardError", guard: "until" }),
		)
		expect(() => refuseShortStart(NOW + SETTLE_MIN_LEFT_MS, "settle", NOW)).not.toThrow()
		expect(() => refuseShortStart(NOW + SETTLE_MIN_LEFT_MS - 1, "settle", NOW)).toThrow(expect.objectContaining({ guard: "until" }))
	})

	it("starts no burn the time left could not take, with every burn after it, to its checkpoint", () => {
		expect(() => gateBurns(undefined, 2, NOW)).not.toThrow()
		expect(() => gateBurns(NOW + 2 * BURN_MS, 2, NOW)).not.toThrow()
		expect(() => gateBurns(NOW + 2 * BURN_MS - 1, 2, NOW)).toThrow(
			expect.objectContaining({ name: "CanaryError", errorClass: "DEADLINE", exitClass: "FAILED" }),
		)
		expect(() => gateBurns(NOW + BURN_MS, 1, NOW)).not.toThrow()
	})

	it("sends no bridge the time left could not take to both burns, and starts a run with room for that and its preflight", () => {
		const need = BRIDGE_TO_BURNS_MS + 2 * BURN_MS
		expect(() => gateBridge(undefined, NOW)).not.toThrow()
		expect(() => gateBridge(NOW + need, NOW)).not.toThrow()
		expect(() => gateBridge(NOW + need - 1, NOW)).toThrow(
			expect.objectContaining({ name: "CanaryError", errorClass: "DEADLINE", exitClass: "FAILED" }),
		)
		expect(RUN_MIN_LEFT_MS).toBeGreaterThan(need)
	})

	it("refuses before any key a run whose preflight left too little for the bridge and both burns", () => {
		const need = BRIDGE_TO_BURNS_MS + 2 * BURN_MS
		expect(() => refuseShortBridge(undefined, NOW)).not.toThrow()
		expect(() => refuseShortBridge(NOW + need, NOW)).not.toThrow()
		expect(() => refuseShortBridge(NOW + need - 1, NOW)).toThrow(expect.objectContaining({ name: "GuardError", guard: "until" }))
	})
})
