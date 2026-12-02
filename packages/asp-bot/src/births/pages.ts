import { LogCursor, type LogResult } from "@aztec-labs/stdlib/logs"
import { fixed } from "../error-text"

/** Payments one scan may read: every non-empty page advances past the last, so this also bounds the pages. */
export const MAX_PAYMENTS = 100_000

type Position = Pick<LogResult, "blockNumber" | "txIndexWithinBlock" | "logIndexWithinTx">

function after(a: Position, b: Position): boolean {
	if (a.blockNumber !== b.blockNumber) return a.blockNumber > b.blockNumber
	if (a.txIndexWithinBlock !== b.txIndexWithinBlock) return a.txIndexWithinBlock > b.txIndexWithinBlock
	return a.logIndexWithinTx > b.logIndexWithinTx
}

/**
 * Every log `page` returns over blocks `fromBlock` to `toBlock`, both inclusive, each page asked for the logs strictly
 * after the last log of the one before, at the node's own page size, until a page comes back empty: a short page is not
 * the end, since nodes serve different sizes. Throws, in fixed words, at a log not strictly after the one before it (the
 * cursor included) or outside the range, and once the pages carry more than {@link MAX_PAYMENTS} logs.
 */
export async function allPages(
	page: (afterLog: LogCursor | undefined) => Promise<LogResult[]>,
	fromBlock: number,
	toBlock: number,
): Promise<LogResult[]> {
	const logs: LogResult[] = []
	let last: LogResult | undefined
	for (;;) {
		const found = await page(last && LogCursor.fromLog(last))
		last = checked(found, last, fromBlock, toBlock)
		if (found.length === 0) return logs
		if (logs.length + found.length > MAX_PAYMENTS) {
			throw fixed(new Error(`births: the payment scan passed its limit of ${MAX_PAYMENTS} payments`))
		}
		logs.push(...found)
	}
}

/** `found`'s last log, once each of its logs comes strictly after the one before, from `last` on, inside the range. */
function checked(found: LogResult[], last: LogResult | undefined, fromBlock: number, toBlock: number): LogResult | undefined {
	let before = last
	for (const log of found) {
		if (before && !after(log, before)) throw fixed(new Error("node: a page of payments is out of order"))
		if (log.blockNumber < fromBlock || log.blockNumber > toBlock) throw fixed(new Error("node: a page of payments is outside the scan"))
		before = log
	}
	return before
}
