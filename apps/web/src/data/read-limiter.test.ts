import { describe, expect, test } from "vitest"
import { readLimiter } from "./read-limiter"

describe("the read limiter", () => {
	test("starts the highest rank first, equal ranks in arrival order, and frees a slot on a rejection or a throw", async () => {
		const pool = readLimiter(1)
		const started: string[] = []
		let release = () => {}
		const first = pool(0n, () => new Promise<void>((ok) => (release = ok)))
		const read = (name: string, rank: bigint, how: "ok" | "reject" | "throw" = "ok") =>
			pool(rank, () => {
				started.push(name)
				if (how === "throw") throw new Error(name)
				return how === "reject" ? Promise.reject(new Error(name)) : Promise.resolve(name)
			})
		// Settled from the start: two reads reject as soon as the slot frees, before the test awaits them.
		const reads = Promise.allSettled([read("low", 1n), read("tie-a", 5n, "throw"), read("tie-b", 5n, "reject"), read("high", 9n)])
		await new Promise((ok) => setTimeout(ok, 0))
		expect(started).toEqual([])
		release()
		await first
		const settled = await reads
		expect(started).toEqual(["high", "tie-a", "tie-b", "low"])
		expect(settled.map((s) => s.status)).toEqual(["fulfilled", "rejected", "rejected", "fulfilled"])
	})
})
