import { MAX_LOGS_PER_TAG } from "@aztec-labs/stdlib/interfaces/api-limit"
import { LogCursor, type LogResult } from "@aztec-labs/stdlib/logs"
import { fixed } from "../error-text"

/** Logs each page asks for. A node may serve fewer, so only an empty page ends a scan. */
export const PAYMENTS_PER_PAGE = MAX_LOGS_PER_TAG

/** Pages of payments one scan may read before it must see the end: 100,000 payments. A deployment past it needs this raised. */
export const MAX_PAYMENT_PAGES = 5_000

type Position = Pick<LogResult, "blockNumber" | "txIndexWithinBlock" | "logIndexWithinTx">

function after(a: Position, b: Position): boolean {
	if (a.blockNumber !== b.blockNumber) return a.blockNumber > b.blockNumber
	if (a.txIndexWithinBlock !== b.txIndexWithinBlock) return a.txIndexWithinBlock > b.txIndexWithinBlock
	return a.logIndexWithinTx > b.logIndexWithinTx
}

/**
 * Every log `page` returns over blocks `fromBlock` to `toBlock`, both inclusive, each page asked for at most
 * {@link PAYMENTS_PER_PAGE} logs strictly after the last log of the one before, until a page comes back empty: a short
 * page is not the end, since a node can serve fewer than asked. Throws, in fixed words, at a page longer than asked, at a
 * log not strictly after the one before it (the cursor included) or outside the range, and when the page after the
 * {@link MAX_PAYMENT_PAGES}th that carried payments still carries one.
 */
export async function allPages(
	page: (afterLog: LogCursor | undefined) => Promise<LogResult[]>,
	fromBlock: number,
	toBlock: number,
): Promise<LogResult[]> {
	const logs: LogResult[] = []
	let last: LogResult | undefined
	for (let read = 1; ; read++) {
		const found = await page(last && LogCursor.fromLog(last))
		last = checked(found, last, fromBlock, toBlock)
		if (found.length === 0) return logs
		if (read > MAX_PAYMENT_PAGES) throw fixed(new Error(`births: the payment scan reached its limit of ${MAX_PAYMENT_PAGES} pages`))
		logs.push(...found)
	}
}

/** `found`'s last log, once each of its logs comes strictly after the one before, from `last` on, inside the range. */
function checked(found: LogResult[], last: LogResult | undefined, fromBlock: number, toBlock: number): LogResult | undefined {
	if (found.length > PAYMENTS_PER_PAGE) throw fixed(new Error("node: a page of payments is longer than asked"))
	let before = last
	for (const log of found) {
		if (before && !after(log, before)) throw fixed(new Error("node: a page of payments is out of order"))
		if (log.blockNumber < fromBlock || log.blockNumber > toBlock) throw fixed(new Error("node: a page of payments is outside the scan"))
		before = log
	}
	return before
}
