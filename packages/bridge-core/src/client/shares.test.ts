import { describe, expect, it } from "vitest"
import { drainedMax, margins, roomOf, type Source, splitWithoutDraining, undrainedMax } from "./shares"

const usdc = (s: string) => BigInt(Math.round(Number(s) * 1e6))
const at1 = (value: bigint): Source => ({ value, room: roomOf(value, 10_000n) })

describe("roomOf", () => {
	it.each([
		["1% off 100", usdc("100"), 10_000n, 0n, usdc("99")],
		["5% off 100", usdc("100"), 50_000n, 0n, usdc("95")],
		[
			"1% off 53.419207 keeps the leading 3 digits, 52.8, so no low digit of the value survives",
			usdc("53.419207"),
			10_000n,
			0n,
			usdc("52.8"),
		],
		["the same 3 digits whatever the decimals: 1% off 1.23456789 at 8 decimals", 123_456_789n, 10_000n, 0n, 122_000_000n],
		["a floor adds to the drawn share, never replaces it", usdc("10"), 10_000n, usdc("1"), usdc("8.9")],
		["the floor's room keeps 3 digits too", usdc("60.005"), 10_000n, usdc("1"), usdc("58.4")],
		["a part of 3 digits or fewer is exact to the base unit", 50n, 10_000n, 0n, 49n],
		["one base unit has no room", 1n, 10_000n, 0n, 0n],
		["a floor at the value leaves none", usdc("1"), 10_000n, usdc("1"), 0n],
	])("%s", (_, value, ppm, floor, room) => {
		expect(roomOf(value, ppm, floor)).toBe(room)
	})

	it("refuses a margin outside 1% to 5% and a negative floor", () => {
		for (const [ppm, floor] of [
			[9_999n, 0n],
			[50_001n, 0n],
			[10_000n, -1n],
		] as const)
			expect(() => roomOf(usdc("1"), ppm, floor)).toThrow(RangeError)
	})
})

describe("margins", () => {
	it("draws once per key and keeps it, spanning 1% to 5% exactly", () => {
		const draws = [0, 0.999_999_999, 0.5]
		const m = margins(() => draws.shift() ?? Number.NaN)
		expect([m("a"), m("b"), m("a"), m("c"), m("b")]).toEqual([10_000n, 50_000n, 10_000n, 30_000n, 50_000n])
		expect(() => margins(() => 1)("a")).toThrow(RangeError)
	})
})

describe("splitWithoutDraining", () => {
	it.each([
		[
			"three labels where two cannot cover with room: all three share, the smallest up to its room, none drained",
			[at1(usdc("100")), at1(usdc("80")), at1(usdc("53.419207"))],
			usdc("185"),
			[usdc("66.1"), usdc("66.1"), usdc("52.8")],
		],
		[
			"an amount equal to one source's value takes a second source, the smaller paying up to its room",
			[at1(usdc("100")), at1(usdc("50"))],
			usdc("100"),
			[usdc("50.5"), usdc("49.5")],
		],
		[
			"past the room of both, the fewest parts past their room, by the least: the other pays its room",
			[at1(usdc("100")), at1(usdc("50"))],
			usdc("148.51"),
			[usdc("99.01"), usdc("49.5")],
		],
		[
			"past it by more than one source's margin, both go past their room, evenly up to their values",
			[at1(usdc("100")), at1(usdc("50"))],
			usdc("149.8"),
			[usdc("99.8"), usdc("50")],
		],
		["the whole of both drains both", [at1(usdc("100")), at1(usdc("50"))], usdc("150"), [usdc("100"), usdc("50")]],
		["one source covering with room pays alone", [at1(usdc("100")), at1(usdc("50"))], usdc("40"), [usdc("40"), 0n]],
	])("%s", (_, sources, amount, pays) => {
		expect(splitWithoutDraining(sources, amount)).toEqual(pays)
	})

	it("in at most two parts, drains among the two largest values only, and refuses past their sum", () => {
		const s = [at1(usdc("100")), at1(usdc("90")), at1(usdc("80"))]
		expect([undrainedMax(s, 2), drainedMax(s, 2)]).toEqual([usdc("188.1"), usdc("190")])
		expect(splitWithoutDraining(s, usdc("150"), 2)).toEqual([usdc("75"), usdc("75"), 0n])
		expect(splitWithoutDraining(s, usdc("190"), 2)).toEqual([usdc("100"), usdc("90"), 0n])
		// Not only the largest values: one part past its room, from a set that holds a smaller one.
		const near = [
			{ value: usdc("100"), room: usdc("95") },
			{ value: usdc("99"), room: usdc("94") },
			{ value: usdc("98"), room: usdc("97") },
		]
		expect(splitWithoutDraining(near, usdc("195"), 2)).toEqual([usdc("98"), 0n, usdc("97")])
		expect(() => splitWithoutDraining(s, usdc("190") + 1n, 2)).toThrow(RangeError)
		expect(() => splitWithoutDraining(s, 0n)).toThrow(RangeError)
	})

	it("over seeded random sources: pays sum to the amount in at most maxParts parts, none past its value, and past room only beyond undrainedMax", () => {
		let seed = 7n
		const next = (n: bigint) => {
			seed = (seed * 6364136223846793005n + 1442695040888963407n) % 2n ** 64n
			return (seed >> 16n) % n
		}
		for (let run = 0; run < 1500; run++) {
			const sources = Array.from({ length: 1 + Number(next(6n)) }, () => {
				const value = 1n + next(usdc("500"))
				return { value, room: roomOf(value, 10_000n + next(40_001n), next(3n) === 0n ? next(usdc("2")) : 0n) }
			})
			const maxParts = 1 + Number(next(BigInt(sources.length)))
			const amount = 1n + next(drainedMax(sources, maxParts))
			const pays = splitWithoutDraining(sources, amount, maxParts)
			const exposed = pays.filter((p, i) => p > (sources[i] as Source).room).length
			expect(pays.reduce((t, p) => t + p, 0n)).toBe(amount)
			expect(pays.filter((p) => p > 0n).length).toBeLessThanOrEqual(maxParts)
			expect(pays.every((p, i) => p >= 0n && p <= (sources[i] as Source).value)).toBe(true)
			if (amount <= undrainedMax(sources, maxParts)) expect(exposed).toBe(0)
			else expect(exposed).toBeGreaterThan(0)
		}
	})
})
