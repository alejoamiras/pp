import { describe, expect, it } from "vitest"
import { onceFulfilled } from "./once"

describe("onceFulfilled", () => {
	it("runs again after an attempt that threw, or that rejected while two callers waited on it", async () => {
		const answers: (() => Promise<number>)[] = [
			() => {
				throw new Error("threw")
			},
			() => Promise.reject(new Error("rejected")),
			() => Promise.resolve(7),
		]
		let calls = 0
		const get = onceFulfilled(() => (answers[calls++] as () => Promise<number>)())
		await expect(get()).rejects.toThrow("threw")
		const [first, second] = [get(), get()]
		expect(second).toBe(first)
		await expect(first).rejects.toThrow("rejected")
		await expect(second).rejects.toThrow("rejected")
		expect(await get()).toBe(7)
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
