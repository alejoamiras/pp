import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { browserTimer } from "./timer"

describe("the abortable sleep", () => {
	beforeEach(() => {
		vi.useFakeTimers()
	})
	afterEach(() => {
		vi.useRealTimers()
	})

	test("resolves true once its time has passed, and not before", async () => {
		let done: boolean | undefined
		void browserTimer.sleep(100).then((v) => {
			done = v
		})
		await vi.advanceTimersByTimeAsync(99)
		expect(done).toBeUndefined()
		await vi.advanceTimersByTimeAsync(1)
		expect(done).toBe(true)
	})

	test("an abort resolves it false at once and clears its timer; a signal already aborted starts none", async () => {
		const stop = new AbortController()
		let done: boolean | undefined
		void browserTimer.sleep(100, stop.signal).then((v) => {
			done = v
		})
		await vi.advanceTimersByTimeAsync(10)
		stop.abort()
		await vi.advanceTimersByTimeAsync(0)
		expect([done, vi.getTimerCount()]).toEqual([false, 0])
		const late = browserTimer.sleep(100, stop.signal)
		expect(vi.getTimerCount()).toBe(0)
		expect(await late).toBe(false)
	})
})
