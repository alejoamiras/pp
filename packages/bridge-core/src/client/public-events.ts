import { EventCursor, getPublicEvents } from "@aztec-labs/aztec.js/events"
import type { EventMetadataDefinition } from "@aztec-labs/stdlib/abi"
import type { AztecNode } from "@aztec-labs/stdlib/interfaces/client"
import { LogCursor, type LogResult } from "@aztec-labs/stdlib/logs"
import { BridgeClientError } from "./errors"

export type PublicEventsFilter = Parameters<typeof getPublicEvents>[2]
export type PublicEventsPage<T> = Awaited<ReturnType<typeof getPublicEvents<T>>>["events"]

type Position = Pick<LogResult, "blockNumber" | "txIndexWithinBlock" | "logIndexWithinTx">

function after(a: Position, b: Position): boolean {
	if (a.blockNumber !== b.blockNumber) return a.blockNumber > b.blockNumber
	if (a.txIndexWithinBlock !== b.txIndexWithinBlock) return a.txIndexWithinBlock > b.txIndexWithinBlock
	return a.logIndexWithinTx > b.logIndexWithinTx
}

/**
 * One page of `def`'s events, and the cursor after its last log, absent only when the page is empty. aztec.js sets
 * its own `nextCursor` only on a page of exactly its page size, so a reader that stops without one stops at any
 * shorter page, though a node's page size is its own; a run read with this cursor ends only at an empty page.
 * @throws BridgeClientError `RPC_INCONSISTENT` when a log is not strictly after the one before it, the cursor
 * included, or lies outside the filter's blocks: a node that ignores either would otherwise never answer an
 * empty page
 */
export async function publicEventsPage<T>(
	node: Pick<AztecNode, "getPublicLogsByTags">,
	def: EventMetadataDefinition,
	filter: PublicEventsFilter,
): Promise<{ events: PublicEventsPage<T>; next?: EventCursor }> {
	let logs: LogResult[] = []
	const recorded = {
		getPublicLogsByTags: async (q: Parameters<AztecNode["getPublicLogsByTags"]>[0]) => {
			const answer = await node.getPublicLogsByTags(q)
			logs = answer[0] ?? []
			return answer
		},
	}
	const { events } = await getPublicEvents<T>(recorded as unknown as AztecNode, def, filter)
	let before: Position | undefined = filter.afterEvent?.toLogCursor()
	const { fromBlock, toBlock } = filter
	for (const log of logs) {
		const outside = (fromBlock !== undefined && log.blockNumber < fromBlock) || (toBlock !== undefined && log.blockNumber >= toBlock)
		if (outside || (before && !after(log, before))) throw new BridgeClientError("RPC_INCONSISTENT")
		before = log
	}
	const last = logs.at(-1)
	return { events, ...(last ? { next: EventCursor.fromLogCursor(LogCursor.fromLog(last)) } : {}) }
}
