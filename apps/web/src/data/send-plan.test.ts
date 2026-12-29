import { MAX_EXIT_LABELS, MAX_SEND_LABELS } from "@pp/bridge-core/wallet-schema"
import { describe, expect, test } from "vitest"
import { fitsOneTx, type PartShape, partShape } from "./chunks"
import { checkedBatch, type LabelFunds, MAX_SEALED_EXIT_LABELS, MAX_SEALED_LABELS, payEvenShares, planSend, sendMax } from "./send-plan"

const LIMITS = { maxTxs: 3 }
const funded = (label: bigint, notes: bigint[], balance = notes.reduce((a, b) => a + b, 0n)): LabelFunds<string> => ({
	label,
	notes,
	balance,
})
/** One note of `cap`. */
const capped = (label: bigint, cap: bigint) => funded(label, [cap])
const closed = (label: bigint, reason: string): LabelFunds<string> => ({ label, reason })
const notesOf = (count: number, value: bigint) => Array.from({ length: count }, () => value)

const txsOf = (p: ReturnType<typeof planSend<string>>) => ("txs" in p ? p.txs.map((tx) => tx.map((s) => [s.label, s.amount])) : p.refuse)

const EXIT = { maxTxs: 3, rule: "exit" } as const

/** The labels largest first takes for `amount`: by cap, the smaller label first on a tie, until covered; four to a transaction. */
function largestFirst(caps: readonly bigint[], amount: bigint): bigint[][] {
	const order = caps
		.map((cap, i) => ({ cap, label: BigInt(i + 1) }))
		.sort((a, b) => (a.cap !== b.cap ? (a.cap > b.cap ? -1 : 1) : a.label < b.label ? -1 : 1))
	const used: bigint[] = []
	for (let i = 0, sum = 0n; sum < amount; i++) {
		const next = order[i] as { cap: bigint; label: bigint }
		used.push(next.label)
		sum += next.cap
	}
	return Array.from({ length: Math.ceil(used.length / 4) }, (_, t) => used.slice(t * 4, t * 4 + 4))
}

/** What the exit rule's even shares hold for one amount. Labels are 1-based indexes into `caps`, one entry each. */
function expectEven(funds: readonly LabelFunds<string>[], caps: readonly bigint[], amount: bigint): void {
	const at = `${caps}: ${amount}`
	const plan = planSend(funds, amount, EXIT)
	if (!("txs" in plan)) throw new Error(`${at} refused`)
	// The labels largest first would use, in the same transactions, whatever order the funds (one entry per label) came in.
	expect(
		plan.txs.map((tx) => tx.map((s) => s.label)),
		at,
	).toEqual(largestFirst(caps, amount))
	expect(planSend([...funds].reverse(), amount, EXIT), at).toEqual(plan)
	const parts = plan.txs.flat().map((s) => ({ amount: s.amount, cap: caps[Number(s.label) - 1] as bigint }))
	const k = BigInt(parts.length)
	const least = parts.reduce((m, p) => (p.cap < m ? p.cap : m), parts[0]?.cap ?? 0n)
	const floor = least < amount / k ? least : amount / k
	expect(
		parts.reduce((sum, p) => sum + p.amount, 0n),
		at,
	).toBe(amount)
	for (const p of parts) {
		expect(p.amount <= p.cap && p.amount >= floor, at).toBe(true)
		// Emptied only when even shares, lifted by the smaller labels, reach its cap, give or take a base unit per label;
		// a label left with funds pays at least every other part less one base unit.
		const lifted = parts.reduce((sum, q) => sum + (q.cap < p.cap ? q.cap : p.cap), 0n)
		if (p.amount === p.cap) expect(lifted <= amount + k - 1n, at).toBe(true)
		else
			expect(
				parts.every((q) => p.amount + 1n >= q.amount),
				at,
			).toBe(true)
	}
}

describe("a send's plan", () => {
	test.each([
		["one label covers it", [capped(1n, 50n), capped(2n, 80n)], 60n, [[[2n, 60n]]]],
		[
			"largest first, the last paying the remainder",
			[capped(1n, 10n), capped(2n, 30n), capped(3n, 20n)],
			45n,
			[
				[
					[2n, 30n],
					[3n, 15n],
				],
			],
		],
		[
			"equal caps: the smaller label first",
			[capped(9n, 20n), capped(1n, 20n), capped(4n, 20n)],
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
			[capped(1n, 10n), capped(2n, 5n)],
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
			[capped(1n, 10n), capped(1n, 30n), capped(2n, 5n)],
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

	test("a balance below what the notes pay bounds the label, which then returns change", () => {
		expect(txsOf(planSend([funded(1n, [40n, 30n], 50n)], 50n, LIMITS))).toEqual([[[1n, 50n]]])
		expect(sendMax([funded(1n, [40n, 30n], 50n)], LIMITS).max).toBe(50n)
		// A balance of zero pays nothing, though the notes read lists some.
		expect(sendMax([funded(1n, [10n], 0n)], LIMITS)).toMatchObject({ max: 0n, capped: false, skipped: [] })
	})

	test("packs whole labels by the nullifier rule, change free: six labels whose 75 leaves change on 8 notes carry 375 in one transaction and 450 in two", () => {
		const six = Array.from({ length: 6 }, (_, i) => funded(BigInt(i + 1), notesOf(8, 10n), 75n))
		expect(sendMax(six, { maxTxs: 1 })).toMatchObject({ max: 375n, capped: true })
		expect(sendMax(six, { maxTxs: 2 })).toMatchObject({ max: 450n, capped: false })
		expect(planSend(six, 376n, { maxTxs: 1 })).toMatchObject({ refuse: "OVER_MAX", max: 375n })
		const whole = planSend(six, 450n, { maxTxs: 2 })
		expect("txs" in whole && whole.txs.map((tx) => tx.length)).toEqual([5, 1])
		// A last part paying less takes no more notes, so it rides with the four whole labels before it.
		const less = planSend(six, 370n, { maxTxs: 1 })
		expect("txs" in less && less.txs.map((tx) => tx.map((p) => p.amount))).toEqual([[75n, 75n, 75n, 75n, 70n]])
	})

	// Fails if a sealed send packs past what one sealed `transfer_private_labels` takes, or splits labels one takes: the
	// wallet would refuse the intent, or the recipient would see more transactions than the notes need.
	test("under the sealed rule, one transaction carries what a send's does, up to 8 labels holding 43 notes", () => {
		expect(MAX_SEALED_LABELS).toBeLessThanOrEqual(MAX_SEND_LABELS)
		const SEALED = { maxTxs: 3, rule: "sealed" } as const
		const labels = (counts: number[]) => counts.map((n, i) => funded(BigInt(i + 1), notesOf(n, 10n)))
		const shapes = (funds: LabelFunds<string>[]) => {
			const all = funds.reduce((sum, f) => sum + ("balance" in f ? f.balance : 0n), 0n)
			const plan = planSend(funds, all, SEALED)
			expect(plan).toEqual(planSend(funds, all, LIMITS))
			return "txs" in plan ? plan.txs.map((tx) => tx.length) : plan.refuse
		}
		expect(shapes(labels([6, 6, 6, 5, 5, 5, 5, 5]))).toEqual([8])
		expect(shapes(labels([7, 6, 6, 5, 5, 5, 5, 5]))).toEqual([7, 1])
		expect(shapes(labels([1, 1, 1, 1, 1, 1, 1, 1, 1]))).toEqual([8, 1])
		expect(shapes(labels([1, 1]))).toEqual([2])
	})

	test("the max counts only what maxTxs transactions carry, and capped says a label that could pay was left out", () => {
		// One-note labels: 8 to a transaction, the call's label bound.
		const thirteen = Array.from({ length: 13 }, (_, i) => capped(BigInt(i + 1), 10n + BigInt(i)))
		// The 8 largest caps are 15..22.
		expect(sendMax(thirteen, { maxTxs: 1 })).toMatchObject({ max: 148n, capped: true })
		expect(planSend(thirteen, 149n, { maxTxs: 1 })).toMatchObject({ refuse: "OVER_MAX", max: 148n })
		expect(sendMax(thirteen, { maxTxs: 2 })).toMatchObject({ max: 208n, capped: false })
		const full = planSend(thirteen, 208n, { maxTxs: 2 })
		expect("txs" in full && full.txs.map((tx) => tx.length)).toEqual([8, 5])
		// A duplicate counts once, at its first entry, even when that entry cannot pay.
		expect(sendMax([closed(1n, "not on the list yet"), ...thirteen], { maxTxs: 2 })).toMatchObject({ max: 198n, capped: false })
	})

	test("no transaction carries no label, nor does a limit that is not a number", () => {
		for (const maxTxs of [0, -1, 0.5, Number.NaN])
			expect(sendMax([capped(1n, 10n)], { maxTxs })).toMatchObject({ max: 0n, capped: true })
		expect(sendMax([capped(1n, 10n), capped(2n, 10n)], { maxTxs: 1.5 }).max).toBe(20n)
		expect(sendMax([closed(1n, "not on the list yet")], { maxTxs: 0 })).toMatchObject({ max: 0n, capped: false })
		expect(planSend([capped(1n, 10n)], 1n, { maxTxs: 0 })).toMatchObject({ refuse: "OVER_MAX", max: 0n })
	})

	test.each([
		["six labels of eight notes", Array.from({ length: 6 }, (_, i) => funded(BigInt(i + 1), notesOf(8, 2n))), 2],
		[
			"mixed note counts and values, one bounded by its balance",
			[
				funded(1n, [3n, 2n, 2n, 1n]),
				funded(2n, notesOf(8, 2n)),
				funded(3n, [5n, 4n], 6n),
				funded(4n, notesOf(7, 3n)),
				funded(5n, [9n, 1n, 1n]),
				funded(6n, notesOf(8, 1n)),
				funded(7n, notesOf(6, 2n)),
				funded(8n, [4n, 4n, 4n]),
			],
			2,
		],
		["twenty one-note labels", Array.from({ length: 20 }, (_, i) => capped(BigInt(i + 1), BigInt(1 + (i % 3)))), 3],
	] as const)("%s: every amount up to the max plans within maxTxs, each transaction inside the rule", (_, funds, maxTxs) => {
		const notes = new Map(funds.map((f) => [f.label, "notes" in f ? f.notes : []]))
		const { max } = sendMax(funds, { maxTxs })
		for (let amount = 1n; amount <= max; amount++) {
			const plan = planSend(funds, amount, { maxTxs })
			if (!("txs" in plan)) throw new Error(`${amount} refused`)
			expect(plan.txs.length).toBeLessThanOrEqual(maxTxs)
			const sends = plan.txs.flat()
			expect(sends.reduce((sum, s) => sum + s.amount, 0n)).toBe(amount)
			expect(new Set(sends.map((s) => s.label)).size).toBe(sends.length)
			for (const tx of plan.txs) {
				const shapes = tx.map((s) => partShape(notes.get(s.label) ?? [], s.amount) as PartShape)
				expect(fitsOneTx(shapes), `${amount}: ${JSON.stringify(shapes)}`).toBe(true)
			}
		}
		expect(planSend(funds, max + 1n, { maxTxs })).toMatchObject({ refuse: "OVER_MAX" })
	})

	test("under the exit rule, four labels to a transaction whatever their notes, so 3 transactions carry 12 labels, each an even share", () => {
		// Thirteen labels of eight notes each: a send's rule would fit five to a transaction.
		const funds = Array.from({ length: 13 }, (_, i) => funded(BigInt(i + 1), notesOf(8, 10n)))
		expect(sendMax(funds, EXIT)).toMatchObject({ max: 960n, capped: true })
		const plan = planSend(funds, 900n, EXIT)
		expect("txs" in plan && plan.txs.map((tx) => tx.length)).toEqual([4, 4, 4])
		// Largest first would pay 80 and 5.
		expect(txsOf(planSend(funds, 85n, EXIT))).toEqual([
			[
				[1n, 42n],
				[2n, 43n],
			],
		])
	})

	// Fails if a sealed exit packs past what one `exit_private_pair` burns, or pairs two labels whose total that call cannot
	// sum as a u128: the wallet would refuse the intent, after the user's review.
	test("under the sealed exit rule, two labels to a transaction, each an even share, and a pair only while their caps stay below 2^128", () => {
		expect(MAX_SEALED_EXIT_LABELS).toBeLessThanOrEqual(MAX_EXIT_LABELS)
		const SEALED_EXIT = { maxTxs: 3, rule: "sealedExit" } as const
		const seven = Array.from({ length: 7 }, (_, i) => funded(BigInt(i + 1), notesOf(8, 10n)))
		expect(sendMax(seven, SEALED_EXIT)).toMatchObject({ max: 480n, capped: true })
		const all = planSend(seven, 480n, SEALED_EXIT)
		expect("txs" in all && all.txs.map((tx) => tx.length)).toEqual([2, 2, 2])
		// A third label starts a second transaction; the shares stay even across them.
		expect(txsOf(planSend(seven, 170n, SEALED_EXIT))).toEqual([
			[
				[1n, 56n],
				[2n, 57n],
			],
			[[3n, 57n]],
		])
		// Caps that reach 2^128 together go apart, though these shares would sum below it; one unit less pairs them.
		const half = 1n << 127n
		const wide = [funded(1n, [half]), funded(2n, [half])]
		expect(txsOf(planSend(wide, half + 1n, SEALED_EXIT))).toEqual([[[1n, half / 2n]], [[2n, half / 2n + 1n]]])
		const below = planSend([funded(1n, [half]), funded(2n, [half - 1n])], half + 1n, SEALED_EXIT)
		expect("txs" in below && below.txs.map((tx) => tx.map((s) => s.label))).toEqual([[1n, 2n]])
	})

	test.each([
		["one label short of the amount: 1 unit spare in all", [10n, 9n, 2n], 20n, [9n, 9n, 2n]],
		["the small label pays all it holds, the large one the rest", [40n, 10n], 45n, [35n, 10n]],
		["both hold more than the share: neither is emptied", [10n, 3n], 5n, [3n, 2n]],
		["equal caps and an odd amount: the later label takes the unit", [3n, 3n], 5n, [2n, 3n]],
		["the whole of every label", [4n, 3n, 3n], 10n, [4n, 3n, 3n]],
	])("even shares: %s", (_, caps, amount, want) => {
		expect(payEvenShares(caps, amount)).toEqual(want)
	})

	test("under even shares, every amount up to the max plans on the labels largest first would use, each within its cap, evenly as the caps allow", () => {
		const sets = [
			[1n, 2n, 3n, 4n, 5n],
			[10n, 9n, 2n],
			[7n, 7n, 7n, 1n],
			[12n, 1n, 1n, 1n, 1n, 1n, 1n],
			Array.from({ length: 13 }, (_, i) => BigInt(1 + ((i * 5) % 7))),
		]
		for (const caps of sets) {
			const funds = caps.map((cap, i) => capped(BigInt(i + 1), cap))
			const { max } = sendMax(funds, EXIT)
			for (let amount = 1n; amount <= max; amount++) expectEven(funds, caps, amount)
		}
	})

	test("a label that cannot pay is listed with its reason and never planned", () => {
		const funds = [capped(1n, 40n), closed(2n, "not on the list yet"), capped(3n, 0n)]
		const plan = planSend(funds, 40n, LIMITS)
		expect(txsOf(plan)).toEqual([[[1n, 40n]]])
		expect(plan.skipped).toEqual([{ label: 2n, reason: "not on the list yet" }])
		expect(plan.max).toBe(40n)
	})

	test("refuses an amount of zero or less, and one above the max, saying the max", () => {
		const funds = [capped(1n, 40n)]
		expect(planSend(funds, 0n, LIMITS)).toMatchObject({ refuse: "AMOUNT_INVALID", max: 40n })
		expect(planSend(funds, -1n, LIMITS)).toMatchObject({ refuse: "AMOUNT_INVALID" })
		expect(planSend(funds, 41n, LIMITS)).toMatchObject({ refuse: "OVER_MAX", max: 40n })
		expect(planSend([], 1n, LIMITS)).toMatchObject({ refuse: "OVER_MAX", max: 0n })
	})
})

describe("a batch the port takes", () => {
	const row = (label: bigint, amount = 1n) => ({ label, amount })

	test("is a copy of the rows, cut to what each declares, so a later change reaches nothing", () => {
		const given = [{ ...row(1n), to: "elsewhere" }]
		const rows = checkedBatch(given)
		given[0] = { ...row(9n), to: "elsewhere" }
		expect(rows).toEqual([row(1n)])
	})

	test("refuses no rows, more than eight, a label twice, and amounts outside 1 to 2^128 - 1", () => {
		const max = (1n << 128n) - 1n
		const eight = Array.from({ length: 8 }, (_, i) => row(BigInt(i + 1)))
		expect(checkedBatch([row(1n, max)])).toEqual([row(1n, max)])
		expect(checkedBatch(eight)).toEqual(eight)
		for (const rows of [[], [...eight, row(9n)], [row(1n), row(1n)], [row(1n, 0n)], [row(1n, -1n)], [row(1n, max + 1n)]])
			expect(() => checkedBatch(rows)).toThrow(RangeError)
	})
})
