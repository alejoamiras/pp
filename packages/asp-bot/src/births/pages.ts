import { MAX_LOGS_PER_TAG } from "@aztec-labs/stdlib/interfaces/api-limit"
import { LogCursor, type LogResult } from "@aztec-labs/stdlib/logs"

/** Pages one payment scan may read: {@link MAX_LOGS_PER_TAG} each, so 100,000 payments. A deployment past it needs this raised. */
export const MAX_PAYMENT_PAGES = 5_000

type Position = Pick<LogResult, "blockNumber" | "txIndexWithinBlock" | "logIndexWithinTx">

function after(a: Position, b: Position): boolean {
	if (a.blockNumber !== b.blockNumber) return a.blockNumber > b.blockNumber
	if (a.txIndexWithinBlock !== b.txIndexWithinBlock) return a.txIndexWithinBlock > b.txIndexWithinBlock
	return a.logIndexWithinTx > b.logIndexWithinTx
}

/**
 * Every log `page` returns over blocks `fromBlock` to `toBlock`, both inclusive, each page asked strictly after the
 * last log of the one before. Throws, in fixed words, when a full page ends at or before the previous one's end or
 * outside the range, and when a full page is the {@link MAX_PAYMENT_PAGES}th.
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
		logs.push(...found)
		if (found.length < MAX_LOGS_PER_TAG) return logs
		const end = found[found.length - 1] as LogResult
		if (last && !after(end, last)) throw new Error("node: a page of payments does not advance")
		if (end.blockNumber < fromBlock || end.blockNumber > toBlock) throw new Error("node: a page of payments ends outside the scan")
		if (read === MAX_PAYMENT_PAGES) throw new Error(`births: the payment scan reached its limit of ${MAX_PAYMENT_PAGES} pages`)
		last = end
	}
}
