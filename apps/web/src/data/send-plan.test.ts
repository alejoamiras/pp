import { describe, expect, test } from "vitest"
import { checkedBatch, type LabelFunds, planSend, sendMax } from "./send-plan"

const LIMITS = { labelsPerTx: 4, maxTxs: 3 }
const pool = (label: bigint, cap: bigint): LabelFunds<string> => ({ label, origin: 0, cap })
const birth = (label: bigint, cap: bigint): LabelFunds<string> => ({ label, origin: 1, cap })
const closed = (label: bigint, reason: string): LabelFunds<string> => ({ label, origin: 0, reason })

const txsOf = (p: ReturnType<typeof planSend<string>>) => ("txs" in p ? p.txs.map((tx) => tx.map((s) => [s.label, s.amount])) : p.refuse)

describe("a send's plan", () => {
	test.each([
		["one label covers it", [pool(1n, 50n), pool(2n, 80n)], 60n, [[[2n, 60n]]]],
		[
			"largest first, the last paying the remainder",
			[pool(1n, 10n), pool(2n, 30n), pool(3n, 20n)],
			45n,
			[
				[
					[2n, 30n],
					[3n, 15n],
				],
			],
		],
		[
			"equal caps: the smaller label first, whatever its origin",
			[pool(9n, 20n), birth(1n, 20n), pool(4n, 20n)],
			50n,
			[
				[
					[1n, 20n],
					[4n, 20n],
					[9n, 10n],
				],
			],
		],
		[
			"exactly the max takes every usable label",
			[pool(1n, 10n), pool(2n, 5n)],
			15n,
			[
				[
					[1n, 10n],
					[2n, 5n],
				],
			],
		],
		[
			"a label listed twice pays once, at its first entry",
			[pool(1n, 10n), pool(1n, 30n), pool(2n, 5n)],
			15n,
			[
				[
					[1n, 10n],
					[2n, 5n],
				],
			],
		],
	] as const)("%s", (_, funds, amount, want) => {
		expect(txsOf(planSend(funds, amount, LIMITS))).toEqual(want)
	})

	test("cuts transactions at four labels, and the max counts only what three transactions carry", () => {
		const thirteen = Array.from({ length: 13 }, (_, i) => pool(BigInt(i + 1), 10n + BigInt(i)))
		expect(txsOf(planSend(thirteen, 100n, LIMITS))).toEqual([
			[
				[13n, 22n],
				[12n, 21n],
				[11n, 20n],
				[10n, 19n],
			],
			[[9n, 18n]],
		])
		const full = planSend(thirteen, 190n, LIMITS)
		expect("txs" in full && full.txs.map((tx) => tx.length)).toEqual([4, 4, 4])
		expect("txs" in full && full.txs[2]?.at(-1)).toEqual({ label: 2n, origin: 0, amount: 3n })
		// The 12 largest caps are 11..22; label 1 (cap 10) is past the cap and never pays.
		expect(sendMax(thirteen, LIMITS)).toMatchObject({ max: 198n, capped: true })
		expect(sendMax(thirteen.slice(1), LIMITS).capped).toBe(false)
		// A duplicate counts once, at its first entry, even when that entry cannot pay.
		expect(sendMax([closed(1n, "not on the list yet"), ...thirteen], LIMITS).capped).toBe(false)
		expect(planSend(thirteen, 199n, LIMITS)).toMatchObject({ refuse: "OVER_MAX", max: 198n })
	})

	test("a label that cannot pay is listed with its reason and never planned", () => {
		const funds = [pool(1n, 40n), closed(2n, "not on the list yet"), pool(3n, 0n)]
		const plan = planSend(funds, 40n, LIMITS)
		expect(txsOf(plan)).toEqual([[[1n, 40n]]])
		expect(plan.skipped).toEqual([{ label: 2n, origin: 0, reason: "not on the list yet" }])
		expect(plan.max).toBe(40n)
	})

	test("refuses an amount of zero or less, and one above the max, saying the max", () => {
		const funds = [pool(1n, 40n)]
		expect(planSend(funds, 0n, LIMITS)).toMatchObject({ refuse: "AMOUNT_INVALID", max: 40n })
		expect(planSend(funds, -1n, LIMITS)).toMatchObject({ refuse: "AMOUNT_INVALID" })
		expect(planSend(funds, 41n, LIMITS)).toMatchObject({ refuse: "OVER_MAX", max: 40n })
		expect(planSend([], 1n, LIMITS)).toMatchObject({ refuse: "OVER_MAX", max: 0n })
	})
})

describe("a batch the port takes", () => {
	const row = (label: bigint, amount = 1n) => ({ label, origin: 0 as const, amount })

	test("is a copy of the rows, cut to what each declares, so a later change reaches nothing", () => {
		const given = [{ ...row(1n), to: "elsewhere" }]
		const rows = checkedBatch(given, 4)
		given[0] = { ...row(9n), to: "elsewhere" }
		expect(rows).toEqual([row(1n)])
	})

	test("refuses no rows, more than the capacity, a label twice, and amounts outside 1 to 2^128 - 1", () => {
		const max = (1n << 128n) - 1n
		expect(checkedBatch([row(1n, max)], 1)).toEqual([row(1n, max)])
		for (const [rows, capacity] of [
			[[], 4],
			[[row(1n), row(2n)], 1],
			[[row(1n), row(1n)], 4],
			[[row(1n, 0n)], 4],
			[[row(1n, -1n)], 4],
			[[row(1n, max + 1n)], 4],
		] as const)
			expect(() => checkedBatch(rows, capacity)).toThrow(RangeError)
	})
})
