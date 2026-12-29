import { describe, expect, test } from "vitest"
import { joinedReports, readLimiter } from "./read-limiter"

const tick = () => new Promise((ok) => setTimeout(ok, 0))

describe("the read limiter", () => {
	test("starts the highest rank, the earliest of equal ranks, and every fourth start the oldest; a rejection or a throw frees a slot", async () => {
		const pool = readLimiter(1)
		const started: string[] = []
		let release = () => {}
		const first = pool("a", 0n, () => new Promise<void>((ok) => (release = ok)))
		const read = (name: string, rank: bigint, how: "ok" | "reject" | "throw" = "ok") =>
			pool("a", rank, () => {
				started.push(name)
				if (how === "throw") throw new Error(name)
				return how === "reject" ? Promise.reject(new Error(name)) : Promise.resolve(name)
			})
		// Settled from the start: two reads reject as soon as the slot frees, before the test awaits them.
		const reads = Promise.allSettled([read("low", 1n), read("tie-a", 5n, "throw"), read("tie-b", 5n, "reject"), read("high", 9n)])
		await tick()
		expect(started).toEqual([])
		release()
		await first
		const settled = await reads
		// "first" was the lane's first start, so its fourth is the oldest waiting.
		expect(started).toEqual(["high", "tie-a", "low", "tie-b"])
		expect(settled.map((s) => s.status)).toEqual(["fulfilled", "rejected", "rejected", "fulfilled"])
	})

	test("takes turns between lanes with reads waiting, whatever their ranks, and keeps a slot from a lane holding all but one", async () => {
		const started: string[] = []
		const held = new Map<string, () => void>()
		const reader = (size: number) => {
			const pool = readLimiter(size)
			return (lane: string, name: string, rank = 0n) =>
				pool(
					lane,
					rank,
					() =>
						new Promise<void>((ok) => {
							started.push(name)
							held.set(name, ok)
						}),
				)
		}
		// A read starts a microtask after its slot frees, so each release waits for the last start.
		const free = async (name: string) => {
			await tick()
			held.get(name)?.()
			await tick()
		}
		const one = reader(1)
		const turns = [one("list", "x", 9n), one("list", "l1", 9n), one("list", "l2", 9n), one("status", "s1"), one("status", "s2")]
		for (const name of ["x", "s1", "l1", "s2", "l2"]) await free(name)
		await Promise.all(turns)
		expect(started).toEqual(["x", "s1", "l1", "s2", "l2"])

		started.length = 0
		const two = reader(2)
		const shared = [two("list", "l1"), two("list", "l2"), two("list", "l3"), two("status", "s1"), two("status", "s2")]
		await tick()
		expect(started).toEqual(["l1", "l2"])
		// Two lanes wait: the list lane holds one slot of two, so it takes no more until the status lane has none waiting.
		await free("l1")
		await free("s1")
		expect(started).toEqual(["l1", "l2", "s1", "s2"])
		for (const name of ["l2", "s2", "l3"]) await free(name)
		await Promise.all(shared)
		expect(started).toEqual(["l1", "l2", "s1", "s2", "l3"])
	})
})

describe("joined reports", () => {
	test("joins a call running for the same key, and a caller that joins late first hears what it reported so far", async () => {
		let report: (items: readonly number[]) => void = () => {}
		let end: (v: string) => void = () => {}
		let runs = 0
		const run = joinedReports<string, number, string>(
			(k: string) => k,
			(_k, r) => {
				runs++
				report = r
				return new Promise<string>((ok) => (end = ok))
			},
		)
		const early: number[][] = []
		const late: number[][] = []
		const first = run("a", (items) => early.push([...items]))
		report([1, 2])
		const second = run("a", (items) => late.push([...items]))
		report([3])
		end("done")
		expect(await Promise.all([first, second])).toEqual(["done", "done"])
		expect([early, late, runs]).toEqual([[[1, 2], [3]], [[1, 2], [3]], 1])
		void run("a")
		expect(runs).toBe(2)
	})
})
