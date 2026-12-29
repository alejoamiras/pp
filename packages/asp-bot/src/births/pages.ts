import { LogCursor, type LogResult } from "@aztec-labs/stdlib/logs"
import { fixed } from "../error-text"

/**
 * The most payments one window holds: once a read holds this many it ends at the last block it read whole. A block
 * holds far fewer: a checkpoint's blobs carry 6 × 4,096 fields, and a payment's log takes 8.
 */
export const PAYMENT_WINDOW = 100_000

type Position = Pick<LogResult, "blockNumber" | "txIndexWithinBlock" | "logIndexWithinTx">

function after(a: Position, b: Position): boolean {
	if (a.blockNumber !== b.blockNumber) return a.blockNumber > b.blockNumber
	if (a.txIndexWithinBlock !== b.txIndexWithinBlock) return a.txIndexWithinBlock > b.txIndexWithinBlock
	return a.logIndexWithinTx > b.logIndexWithinTx
}

/**
 * One window of the logs `page` returns from block `fromBlock` on, up to `toBlock`, both inclusive, each page asked
 * for the logs strictly after the last log of the one before, at the node's own page size. `through` is the last
 * block whose logs the window holds whole: `toBlock` once a page comes back empty (a short page is not the end,
 * since nodes serve different sizes); else, once the window holds {@link PAYMENT_WINDOW} logs, the block before the
 * last log's. Throws, in fixed words, at a log not strictly after the one before it (the cursor included) or outside
 * the range, and when one block alone fills the window.
 */
export async function windowPages(
	page: (afterLog: LogCursor | undefined) => Promise<LogResult[]>,
	fromBlock: number,
	toBlock: number,
): Promise<{ logs: LogResult[]; through: number }> {
	const logs: LogResult[] = []
	let last: LogResult | undefined
	for (;;) {
		const found = await page(last && LogCursor.fromLog(last))
		last = checked(found, last, fromBlock, toBlock)
		if (!last || found.length === 0) return { logs, through: toBlock }
		// One push per log: a spread of a node's page as arguments has an engine limit.
		for (const log of found) logs.push(log)
		if (logs.length >= PAYMENT_WINDOW) return cut(logs, Number(last.blockNumber))
	}
}

/** `logs` up to the block before `open`, the one whose logs may go on past the window. */
function cut(logs: LogResult[], open: number): { logs: LogResult[]; through: number } {
	const whole = logs.filter((l) => l.blockNumber < open)
	if (whole.length === 0) throw fixed(new Error(`node: block ${open} holds ${PAYMENT_WINDOW} payments or more`))
	return { logs: whole, through: open - 1 }
}

/**
 * `found`'s last log, once each of its logs names a whole block inside the range and comes strictly after the one
 * before, from `last` on.
 */
function checked(found: LogResult[], last: LogResult | undefined, fromBlock: number, toBlock: number): LogResult | undefined {
	let before = last
	for (const log of found) {
		const block: number = log.blockNumber
		if (!Number.isSafeInteger(block) || block < fromBlock || block > toBlock) {
			throw fixed(new Error("node: a page of payments is outside the scan"))
		}
		if (before && !after(log, before)) throw fixed(new Error("node: a page of payments is out of order"))
		before = log
	}
	return before
}
