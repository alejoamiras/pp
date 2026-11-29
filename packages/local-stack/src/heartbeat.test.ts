import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { startHeartbeat } from "./heartbeat.ts"

const TICK = 20
/** Fake timers do not reach Bun.sleep. */
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

describe("heartbeat", () => {
	beforeEach(() => {
		vi.useFakeTimers()
	})
	afterEach(() => {
		vi.useRealTimers()
	})

	test("a beat longer than a tick skips the tick it overlaps and never runs twice at once", async () => {
		const starts: number[] = []
		let openNow = 0
		let maxOpen = 0
		const t0 = Date.now()
		const hb = startHeartbeat({
			intervalMs: TICK,
			slowMs: 1_000,
			stopWaitMs: 1_000,
			log: () => {},
			beat: async () => {
				starts.push(Date.now() - t0)
				maxOpen = Math.max(maxOpen, ++openNow)
				await sleep(TICK * 1.3)
				openNow--
			},
		})
		await vi.advanceTimersByTimeAsync(TICK * 9)
		// The beat that started on the last tick is still open; stop waits for it.
		const stopped = hb.stop()
		await vi.advanceTimersByTimeAsync(TICK * 2)
		await stopped
		expect(maxOpen).toBe(1)
		// Each 26 ms beat covers the next tick, so beats land on every other tick of the fixed grid.
		expect(starts).toEqual([1, 3, 5, 7, 9].map((n) => n * TICK))
	})

	test("counts failures in a row, resets on success, and honours due()", async () => {
		const lines: string[] = []
		const outcomes = [false, false, true]
		let dueCalls = 0
		const hb = startHeartbeat({
			intervalMs: TICK,
			slowMs: 1_000,
			stopWaitMs: 1_000,
			log: (l) => lines.push(l),
			due: async () => ++dueCalls % 2 === 1,
			beat: async () => {
				if (!(outcomes.shift() ?? true)) throw new Error("node down")
			},
		})
		await vi.advanceTimersByTimeAsync(TICK * 8)
		await hb.stop()
		// Eight ticks ask due() eight times; the four it allows fail, fail, pass, pass.
		expect(dueCalls).toBe(8)
		expect(lines.filter((l) => l.includes("node down")).map((l) => l.match(/\((\d) in a row\)/)?.[1])).toEqual(["1", "2"])
		expect(hb.beats).toBe(2)
		expect(hb.failuresInARow).toBe(0)
	})

	test("logs a late beat, and stop aborts it and waits at most stopWaitMs", async () => {
		const lines: string[] = []
		let aborted = false
		const hb = startHeartbeat({
			intervalMs: TICK,
			slowMs: TICK,
			stopWaitMs: 50,
			log: (l) => lines.push(l),
			beat: (signal) =>
				new Promise<void>(() => {
					signal.addEventListener("abort", () => {
						aborted = true
					})
				}),
		})
		await vi.advanceTimersByTimeAsync(TICK * 3)
		expect(lines.some((l) => l.includes("heartbeat beat open for"))).toBe(true)
		let stopped = false
		void hb.stop().then(() => {
			stopped = true
		})
		await vi.advanceTimersByTimeAsync(49)
		expect(aborted).toBe(true)
		expect(stopped).toBe(false)
		await vi.advanceTimersByTimeAsync(1)
		expect(stopped).toBe(true)
		await hb.stop()
	})
})
