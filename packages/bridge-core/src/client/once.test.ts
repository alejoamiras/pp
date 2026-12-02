import { describe, expect, it } from "vitest"
import { onceFulfilled } from "./once"

describe("onceFulfilled", () => {
	it("drops an attempt two callers shared once it rejects, before their handlers or the loader's own run, and runs again", async () => {
		let fail: (err: Error) => void = () => {}
		const failing = new Promise<number>((_, no) => (fail = no))
		const answers: (() => Promise<number>)[] = [
			() => {
				throw new Error("threw")
			},
			() => failing,
			() => Promise.resolve(7),
		]
		let calls = 0
		const get = onceFulfilled(() => (answers[calls++] as () => Promise<number>)())
		expect(() => get()).toThrow("threw")
		const [first, second] = [get(), get()]
		expect(second).toBe(first)
		// Attached before the rejection: one on the shared attempt, one on the loader's promise after the getter's.
		const retried = first.catch(() => get())
		const fromLoader = failing.catch(() => get())
		fail(new Error("rejected"))
		await expect(second).rejects.toThrow("rejected")
		expect([await fromLoader, await retried]).toEqual([7, 7])
		expect(calls).toBe(3)
	})

	it("shares an attempt while it runs and keeps it once fulfilled", async () => {
		let calls = 0
		let answer: (v: number) => void = () => {}
		const get = onceFulfilled(() => {
			calls++
			return new Promise<number>((ok) => (answer = ok))
		})
		const [first, second] = [get(), get()]
		expect(second).toBe(first)
		answer(7)
		expect(await first).toBe(7)
		expect(get()).toBe(first)
		expect(calls).toBe(1)
	})
})
