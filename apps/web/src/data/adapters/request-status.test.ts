/** The status reads through aztec.js's own `getPublicEvents`, which decodes each log and pages only at a full page. */
import { Fr } from "@aztec-labs/aztec.js/fields"
import { describe, expect, test, vi } from "vitest"
import type { AztecAddress } from "../stack-types"
import { browserTimer } from "../timer"
import { StatusLimitReached } from "../errors"
import { paidInHistory, requestStatuses, type StatusNode } from "./request-status"
import { requestPaid } from "./requests"

const TOKEN = `0x${"09".repeat(32)}` as AztecAddress
const OWNER = `0x${"1c".repeat(32)}` as AztecAddress
const WANTED = 0xc0n
type Cursor = { blockNumber: number; txIndexWithinBlock: number; logIndexWithinTx: number }

/** A node holding one `RequestPaid` log per entry, in chain order, serving at most `cap` per page. */
function nodeWith(commitments: bigint[], cap: number) {
	const logs = commitments.map((commitment, i) => ({
		blockNumber: 10 + Math.floor(i / 4),
		txIndexWithinBlock: Math.floor(i / 2) % 2,
		logIndexWithinTx: i % 2,
		// The log's first field is its tag; the event's fields follow: commitment, payer, amount, eph_x, intake.
		logData: [
			Fr.ZERO,
			new Fr(commitment),
			new Fr(0x2bn),
			new Fr(commitment === WANTED ? 5_000_000n : 1n),
			new Fr(0xe1n),
			new Fr(0x1ean),
		],
	}))
	const later = (l: Cursor, c: Cursor) =>
		l.blockNumber !== c.blockNumber
			? l.blockNumber > c.blockNumber
			: l.txIndexWithinBlock !== c.txIndexWithinBlock
				? l.txIndexWithinBlock > c.txIndexWithinBlock
				: l.logIndexWithinTx > c.logIndexWithinTx
	let reads = 0
	const node = {
		getChainTips: async () => ({ proposed: { number: 100, hash: `0x${"cc".repeat(32)}` }, finalized: { block: { number: 90 } } }),
		getPublicLogsByTags: async (q: { tags: unknown[]; fromBlock?: number }) => {
			reads++
			const afterLog = (q.tags[0] as { afterLog?: Cursor }).afterLog
			return [logs.filter((l) => l.blockNumber >= (q.fromBlock ?? 1) && (!afterLog || later(l, afterLog))).slice(0, cap)]
		},
	}
	return { node: node as unknown as StatusNode, reads: () => reads }
}

const chainOf = (node: StatusNode) => ({ node, timer: browserTimer })
const others = (n: number) => Array.from({ length: n }, (_, i) => 0x1000n + BigInt(i))

describe("request status through aztec.js's event reader", () => {
	test.each([
		["exactly 20 logs, where aztec.js names a cursor", 20],
		["fewer logs, where it names none", 7],
	])("pages of %s read on to the empty page, two logs per transaction", async (_, cap) => {
		const { node, reads } = nodeWith([...others(45), WANTED], cap)
		await expect(paidInHistory(chainOf(node), requestPaid, TOKEN, WANTED)).resolves.toBe(true)
		expect(reads()).toBe(Math.ceil(46 / cap))
		const statuses = requestStatuses({ ...chainOf(node), paidEvent: requestPaid, token: TOKEN, gapMs: 0 })
		statuses.listing(OWNER)(
			new Map([
				[0xc3n, { block: 10, finalized: 90 }],
				[0x1000n, { block: 10, finalized: 90 }],
				[WANTED, { block: 10, finalized: 90 }],
			]),
		)
		// Each row's amount comes from its own payment's log as aztec.js decodes it.
		await expect(Promise.all([statuses.status(0xc3n), statuses.status(0x1000n), statuses.status(WANTED)])).resolves.toEqual([
			{ status: "waiting" },
			{ status: "paid", amount: 1n, final: true },
			{ status: "paid", amount: 5_000_000n, final: true },
		])
		expect(reads()).toBe(Math.ceil(46 / cap) * 2 + 1)
	})

	const gc = (globalThis as { Bun?: { gc(force: boolean): void } }).Bun?.gc
	test.skipIf(!gc)("a read answered before its deadline is not kept once the scan is done", async () => {
		const { node } = nodeWith(others(140), 7)
		const answers: WeakRef<object>[] = []
		const watched = {
			...node,
			getPublicLogsByTags: async (q: Parameters<StatusNode["getPublicLogsByTags"]>[0]) => {
				const answer = await node.getPublicLogsByTags(q)
				answers.push(new WeakRef(answer))
				return answer
			},
		} as StatusNode
		await expect(paidInHistory(chainOf(watched), requestPaid, TOKEN, WANTED)).resolves.toBe(false)
		for (let i = 0; i < 3; i++) {
			await new Promise((resolve) => setTimeout(resolve, 0))
			gc?.(true)
		}
		// A conservative collector may keep a stray one; a leak keeps every answer.
		expect(answers.length).toBe(21)
		expect(answers.filter((a) => a.deref() !== undefined).length).toBeLessThan(4)
	})
})

/**
 * A node holding one `RequestPaid` log of amount 1 per entry, in entry order, serving `cap` per page, at the tips
 * `tips` names when asked; `replace` swaps the entries, as the chain replacing blocks.
 */
function chainNode(
	entries: { commitment: bigint; block: number }[],
	tips: { proposed: number; finalized: number },
	cap = 1,
	fail?: { at: number },
	/** A node that takes the cursor alone once one is given, whatever block the query starts from. */
	cursorOnly = false,
) {
	const logsOf = (list: typeof entries) => {
		const inBlock = new Map<number, number>()
		return list.map(({ commitment, block }) => {
			const tx = inBlock.get(block) ?? 0
			inBlock.set(block, tx + 1)
			return {
				blockNumber: block,
				txIndexWithinBlock: tx,
				logIndexWithinTx: 0,
				logData: [Fr.ZERO, new Fr(commitment), new Fr(0x2bn), new Fr(1n), new Fr(0xe1n), new Fr(0x1ean)],
			}
		})
	}
	let logs = logsOf(entries)
	const later = (l: Cursor, c: Cursor) =>
		l.blockNumber !== c.blockNumber
			? l.blockNumber > c.blockNumber
			: l.txIndexWithinBlock !== c.txIndexWithinBlock
				? l.txIndexWithinBlock > c.txIndexWithinBlock
				: l.logIndexWithinTx > c.logIndexWithinTx
	const asked: number[] = []
	const node = {
		getChainTips: async () => ({
			proposed: { number: tips.proposed, hash: `0x${"cc".repeat(32)}` },
			finalized: { block: { number: tips.finalized } },
		}),
		getPublicLogsByTags: async (q: { tags: unknown[]; fromBlock?: number }) => {
			const afterLog = (q.tags[0] as { afterLog?: Cursor }).afterLog
			asked.push(afterLog?.blockNumber ?? 0)
			if (fail && asked.length === fail.at) throw new Error("node down")
			const from = afterLog && cursorOnly ? 1 : (q.fromBlock ?? 1)
			return [logs.filter((l) => l.blockNumber >= from && (!afterLog || later(l, afterLog))).slice(0, cap)]
		},
	}
	const replace = (next: typeof entries) => {
		logs = logsOf(next)
	}
	return { node: node as unknown as StatusNode, asked, replace }
}

const statusesOver = (node: StatusNode) => requestStatuses({ ...chainOf(node), paidEvent: requestPaid, token: TOKEN, gapMs: 0 })
const OPEN = 0xc3n

describe("a payment's finality", () => {
	test("a payment above the finalized tip of the same poll reads as paid, not final; at or below it, final", async () => {
		const { node } = nodeWith([WANTED], 20)
		let finalized = 9
		const tipped = {
			...node,
			getChainTips: async () => ({
				proposed: { number: 100, hash: `0x${"cc".repeat(32)}` },
				finalized: { block: { number: finalized } },
			}),
		} as StatusNode
		const statuses = requestStatuses({ ...chainOf(tipped), paidEvent: requestPaid, token: TOKEN, gapMs: 0 })
		statuses.listing(OWNER)(new Map([[WANTED, { block: 10, finalized: 9 }]]))
		await expect(statuses.status(WANTED)).resolves.toEqual({ status: "paid", amount: 5_000_000n, final: false })
		finalized = 10
		await expect(statuses.status(WANTED)).resolves.toEqual({ status: "paid", amount: 5_000_000n, final: true })
	})

	test("a payment in a block the chain drops reads waiting at the next poll", async () => {
		const tips = { proposed: 100, finalized: 90 }
		const kept = others(3).map((c) => ({ commitment: c, block: 20 }))
		const { node, replace } = chainNode([...kept, { commitment: WANTED, block: 95 }], tips)
		const statuses = statusesOver(node)
		statuses.listing(OWNER)(new Map([[WANTED, { block: 10, finalized: 90 }]]))
		await expect(statuses.status(WANTED)).resolves.toEqual({ status: "paid", amount: 1n, final: false })
		replace(kept)
		await expect(statuses.status(WANTED)).resolves.toEqual({ status: "waiting" })
	})

	test("a payment that lands in a replaced block below logs an earlier poll read past the finalized tip is still found", async () => {
		const tips = { proposed: 100, finalized: 90 }
		const final = others(3).map((c) => ({ commitment: c, block: 20 }))
		const { node, replace } = chainNode([...final, { commitment: 0x2000n, block: 95 }], tips)
		const statuses = statusesOver(node)
		statuses.listing(OWNER)(new Map([[WANTED, { block: 10, finalized: 90 }]]))
		await expect(statuses.status(WANTED)).resolves.toEqual({ status: "waiting" })
		replace([...final, { commitment: WANTED, block: 93 }])
		await expect(statuses.status(WANTED)).resolves.toEqual({ status: "paid", amount: 1n, final: false })
	})
})

describe("a scan longer than one poll", () => {
	test("goes on from where the last poll got through finalized blocks, and both rows resolve", async () => {
		const before = others(600).map((commitment, i) => ({ commitment, block: 10 + Math.floor(i / 4) }))
		const { node, asked } = chainNode([...before, { commitment: WANTED, block: 200 }], { proposed: 1_000, finalized: 900 })
		const statuses = statusesOver(node)
		const rows = new Map([
			[WANTED, { block: 10, finalized: 900 }],
			[OPEN, { block: 10, finalized: 900 }],
		])
		statuses.listing(OWNER)(rows)
		const poll = () => Promise.all([statuses.status(WANTED), statuses.status(OPEN)])
		await expect(poll()).resolves.toEqual([{ status: "checking" }, { status: "checking" }])
		expect(asked).toHaveLength(500)
		await expect(poll()).resolves.toEqual([{ status: "paid", amount: 1n, final: true }, { status: "waiting" }])
		// The second poll read the 101 logs left and the empty page, never the 500 before.
		expect(asked).toHaveLength(602)
		// A paid row in a finalized block is not read again; the open one reads on from there.
		await expect(poll()).resolves.toEqual([{ status: "paid", amount: 1n, final: true }, { status: "waiting" }])
		expect(asked).toHaveLength(603)
	})

	test("a poll that reads only blocks past the finalized tip moves nothing, stops at the limit, and reads them all again", async () => {
		const pending = others(600).map((commitment) => ({ commitment, block: 95 }))
		const { node, asked } = chainNode(pending, { proposed: 100, finalized: 90 })
		const statuses = statusesOver(node)
		statuses.listing(OWNER)(new Map([[OPEN, { block: 10, finalized: 90 }]]))
		await expect(statuses.status(OPEN)).rejects.toBeInstanceOf(StatusLimitReached)
		await expect(statuses.status(OPEN)).rejects.toBeInstanceOf(StatusLimitReached)
		expect(asked.filter((b) => b === 0)).toHaveLength(2)
	})

	test("a node whose finalized tip is below the checkpoint has the scan start over", async () => {
		const tips = { proposed: 100, finalized: 90 }
		const { node, asked, replace } = chainNode([{ commitment: WANTED, block: 80 }], tips)
		const statuses = statusesOver(node)
		statuses.listing(OWNER)(new Map([[WANTED, { block: 10, finalized: 90 }]]))
		await expect(statuses.status(WANTED)).resolves.toEqual({ status: "paid", amount: 1n, final: true })
		// A server behind the last one, whose chain does not hold that payment yet.
		Object.assign(tips, { proposed: 70, finalized: 60 })
		replace([])
		await expect(statuses.status(WANTED)).resolves.toEqual({ status: "waiting" })
		expect(asked.at(-1)).toBe(0)
	})

	test("a poll that fails after reading finalized blocks keeps the last checkpoint, and the next poll reads them again", async () => {
		const entries = others(600).map((commitment, i) => ({ commitment, block: 10 + Math.floor(i / 4) }))
		const { node, asked } = chainNode([...entries, { commitment: WANTED, block: 200 }], { proposed: 1_000, finalized: 900 }, 1, {
			at: 520,
		})
		const statuses = statusesOver(node)
		statuses.listing(OWNER)(new Map([[WANTED, { block: 10, finalized: 900 }]]))
		await expect(statuses.status(WANTED)).resolves.toEqual({ status: "checking" })
		await expect(statuses.status(WANTED)).rejects.toThrow("node down")
		await expect(statuses.status(WANTED)).resolves.toEqual({ status: "paid", amount: 1n, final: true })
		// The failed poll's 20 reads past the checkpoint are read again, from where the first poll stopped.
		expect(asked[520]).toBe(asked[500])
	})

	test("exactly a poll's worth of logs answers checking, and the next poll reads the empty page", async () => {
		const entries = others(500).map((commitment, i) => ({ commitment, block: 10 + Math.floor(i / 4) }))
		const { node, asked } = chainNode(entries, { proposed: 1_000, finalized: 900 })
		const statuses = statusesOver(node)
		statuses.listing(OWNER)(new Map([[OPEN, { block: 10, finalized: 900 }]]))
		await expect(statuses.status(OPEN)).resolves.toEqual({ status: "checking" })
		await expect(statuses.status(OPEN)).resolves.toEqual({ status: "waiting" })
		expect(asked).toHaveLength(501)
	})

	test("the same request listed at a later block starts over when the checkpoint lies below its new start", async () => {
		const tips = { proposed: 3_000, finalized: 2_900 }
		const entries = [
			{ commitment: 0x3000n, block: 1_100 },
			{ commitment: 0x3001n, block: 1_500 },
			{ commitment: WANTED, block: 2_200 },
		]
		const { node, asked, replace } = chainNode(entries.slice(0, 1), tips, 1, undefined, true)
		const statuses = statusesOver(node)
		statuses.listing(OWNER)(new Map([[WANTED, { block: 1_500, finalized: 1_400 }]]))
		await expect(statuses.status(WANTED)).resolves.toEqual({ status: "waiting" })
		// The opening moved to a later block, past a payment that landed since.
		replace(entries)
		statuses.listing(OWNER)(new Map([[WANTED, { block: 2_100, finalized: 2_900 }]]))
		await expect(statuses.status(WANTED)).resolves.toEqual({ status: "paid", amount: 1n, final: true })
		// The second poll starts over rather than going on from the checkpoint at 1,100.
		expect(asked).toEqual([0, 1_100, 0])
	})

	test("a page that spans the finalized tip moves the checkpoint only to its last finalized log", async () => {
		const tips = { proposed: 100, finalized: 90 }
		const final = [85, 88, 90].map((block, i) => ({ commitment: 0x4000n + BigInt(i), block }))
		const { node, asked, replace } = chainNode(
			[...final, { commitment: WANTED, block: 93 }, { commitment: 0x4100n, block: 95 }],
			tips,
			20,
		)
		const statuses = statusesOver(node)
		statuses.listing(OWNER)(new Map([[WANTED, { block: 10, finalized: 90 }]]))
		await expect(statuses.status(WANTED)).resolves.toEqual({ status: "paid", amount: 1n, final: false })
		replace([...final, { commitment: 0x4100n, block: 95 }])
		await expect(statuses.status(WANTED)).resolves.toEqual({ status: "waiting" })
		// One page, which saw the payment, then the next poll from the log at block 90.
		expect(asked).toEqual([0, 90, 95])
	})

	// The first poll's checkpoint lies past the payment, within the second poll's window: reused, it would skip the payment.
	test.each([
		["another request joins the rows", [OPEN], [OPEN, 0xd2n], 0xd2n, [2_050, 2_055], 2_060],
		["the request's opening moves to an earlier block", [WANTED], [WANTED], WANTED, [2_100, 1_100], 1_500],
	])(
		"a checkpoint is reused only for the same requests from the same or a later start: %s",
		async (_, first, second, paid, [was, now], at) => {
			const { node } = chainNode(
				[
					{ commitment: paid, block: at },
					{ commitment: 0x5000n, block: 2_100 },
				],
				{ proposed: 3_000, finalized: 2_900 },
			)
			const statuses = statusesOver(node)
			const rows = (list: bigint[], block: number) =>
				new Map(list.map((c) => [c, { block: c === paid ? block : was, finalized: 2_900 }]))
			statuses.listing(OWNER)(rows(first, was))
			await expect(statuses.status(first[0]!)).resolves.toEqual({ status: "waiting" })
			statuses.listing(OWNER)(rows(second, now))
			await expect(statuses.status(paid)).resolves.toEqual({ status: "paid", amount: 1n, final: true })
		},
	)

	test("an older request listed later is read from its own start, not from the newer one's checkpoint", async () => {
		const OLDER = 0xd1n
		const { node } = chainNode([{ commitment: OLDER, block: 20 }], { proposed: 3_000, finalized: 2_900 })
		const statuses = statusesOver(node)
		statuses.listing(OWNER)(new Map([[OPEN, { block: 2_050, finalized: 2_900 }]]))
		await expect(statuses.status(OPEN)).resolves.toEqual({ status: "waiting" })
		statuses.listing(OWNER)(
			new Map([
				[OLDER, { block: 10, finalized: 2_900 }],
				[OPEN, { block: 2_050, finalized: 2_900 }],
			]),
		)
		await expect(statuses.status(OLDER)).resolves.toEqual({ status: "paid", amount: 1n, final: true })
	})
})

/** `node`, whose first page read waits for `open`. */
function firstPageHeld(node: StatusNode) {
	let open = () => {}
	const held = new Promise<void>((r) => (open = r))
	let first = true
	const gated = {
		...node,
		getPublicLogsByTags: async (q: never) => {
			const page = await node.getPublicLogsByTags(q)
			if (first) {
				first = false
				await held
			}
			return page
		},
	} as StatusNode
	return { node: gated, open }
}

describe("forgetting the statuses", () => {
	test("a listing, a poll and a poll queued behind it keep nothing; listed again, a request is read from its window's start", async () => {
		const chain = chainNode([{ commitment: 0x2000n, block: 20 }], { proposed: 100, finalized: 90 })
		const { node, open } = firstPageHeld(chain.node)
		const statuses = statusesOver(node)
		const rows = new Map([[WANTED, { block: 10, finalized: 90 }]])
		statuses.listing(OWNER)(rows)
		const late = statuses.status(WANTED)
		await vi.waitFor(() => expect(chain.asked).toHaveLength(1))
		// A row listed while that poll runs: its status queues the next poll behind it.
		statuses.listing(OWNER)(new Map([...rows, [OPEN, { block: 10, finalized: 90 }]]))
		const queued = statuses.status(OPEN)
		const lateListing = statuses.listing(OWNER)
		statuses.forget()
		lateListing(new Map([[0xd1n, { block: 10, finalized: 90 }]]))
		// The next session lists the same owner before the old polls end.
		statuses.listing(OWNER)(rows)
		open()
		await expect(late).resolves.toEqual({ status: "waiting" })
		await expect(queued).rejects.toThrow()
		await expect(statuses.status(0xd1n)).rejects.toThrow()
		await expect(statuses.status(WANTED)).resolves.toEqual({ status: "waiting" })
		// Two pages for the old poll, two for the new one from the window's start; none for the queued one.
		expect(chain.asked).toEqual([0, 20, 0, 20])
	})

	test("a poll waiting out the gap after the last one never starts once forgotten, and reads nothing", async () => {
		const { node, asked } = chainNode([{ commitment: 0x2000n, block: 20 }], { proposed: 100, finalized: 90 })
		const statuses = requestStatuses({ ...chainOf(node), paidEvent: requestPaid, token: TOKEN, gapMs: 200 })
		const rows = new Map([[WANTED, { block: 10, finalized: 90 }]])
		statuses.listing(OWNER)(rows)
		await expect(statuses.status(WANTED)).resolves.toEqual({ status: "waiting" })
		const queued = statuses.status(WANTED)
		// Into the gap's wait, then forgotten; the next session lists the same owner while the old poll still waits.
		await new Promise((r) => setTimeout(r, 20))
		statuses.forget()
		statuses.listing(OWNER)(rows)
		await expect(queued).rejects.toThrow()
		expect(asked).toEqual([0, 20])
	})
})
