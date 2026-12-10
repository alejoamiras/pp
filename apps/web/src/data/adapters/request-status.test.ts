/** The status reads through aztec.js's own `getPublicEvents`, which decodes each log and pages only at a full page. */
import { Fr } from "@aztec-labs/aztec.js/fields"
import { describe, expect, test } from "vitest"
import type { AztecAddress } from "../stack-types"
import { browserTimer } from "../timer"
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
			{ status: "paid", amount: 1n },
			{ status: "paid", amount: 5_000_000n },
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
