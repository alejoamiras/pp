import { describe, expect, it } from "vitest"
import { onceFulfilled } from "./once"

describe("onceFulfilled", () => {
	it("drops an attempt two callers shared once it rejects, before they see it, and runs again", async () => {
		const answers: (() => Promise<number>)[] = [
			() => {
				throw new Error("threw")
			},
			() => new Promise((_, no) => setTimeout(() => no(new Error("rejected")), 0)),
			() => Promise.resolve(7),
		]
		let calls = 0
		const get = onceFulfilled(() => (answers[calls++] as () => Promise<number>)())
		expect(() => get()).toThrow("threw")
		const [first, second] = [get(), get()]
		expect(second).toBe(first)
		await expect(second).rejects.toThrow("rejected")
		expect(await first.catch(() => get())).toBe(7)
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
