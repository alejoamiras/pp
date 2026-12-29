import { FinalizedBlocks, type FinalizedRead } from "@pp/l1-http"
import type { Transport } from "viem"
import { headOf } from "./discovery.ts"

/**
 * The most a {@link KeptLogs} holds, in characters of keys and answers. An answer to a window with no event takes about
 * 200, and a first discovery pass on Sepolia reads about 3 × 211 windows.
 */
export const KEPT_LOGS_CAP_BYTES = 8 * 1024 * 1024

const QUANTITY = /^0x[0-9a-f]{1,16}$/i

type Range = { key: string; from: bigint; to: bigint }

/** The range one `eth_getLogs` filter names by hex block numbers, keyed by its params; none for a tag or a block hash. */
function rangeOf(params: unknown): Range | undefined {
	if (!Array.isArray(params) || params.length !== 1) return undefined
	const f = params[0] as { fromBlock?: unknown; toBlock?: unknown; blockHash?: unknown } | null
	if (typeof f !== "object" || f === null || f.blockHash !== undefined) return undefined
	const { fromBlock, toBlock } = f
	if (typeof fromBlock !== "string" || typeof toBlock !== "string" || !QUANTITY.test(fromBlock) || !QUANTITY.test(toBlock))
		return undefined
	return { key: JSON.stringify(params), from: BigInt(fromBlock), to: BigInt(toBlock) }
}

/** Whether `answer` is a log list whose every log is unremoved and lies inside `r`. */
function logsInside(answer: unknown, r: Range): boolean {
	if (!Array.isArray(answer)) return false
	return answer.every((log) => {
		const { blockNumber, removed } = (log ?? {}) as { blockNumber?: unknown; removed?: unknown }
		if (removed === true || typeof blockNumber !== "string" || !QUANTITY.test(blockNumber)) return false
		const n = BigInt(blockNumber)
		return n >= r.from && n <= r.to
	})
}

/**
 * A pool client's answers to `eth_getLogs` ranges that end at or below a block its endpoint named finalized, which
 * cannot change, so a discovery pass that starts again reads only the windows it holds no answer to. In memory only,
 * lost on reload. It holds at most `capBytes` of keys and answers: past it the oldest kept answers go, and a pass
 * reads those again from the endpoint; an answer over the cap by itself is not kept. The one limit: an endpoint that
 * names as finalized a block that is not, or answers a finalized range from a backend that has not reached it, is
 * believed until a reload.
 */
export class KeptLogs {
	readonly #answers = new Map<string, string>()
	#bytes = 0
	readonly capBytes: number

	constructor(capBytes = KEPT_LOGS_CAP_BYTES) {
		this.capBytes = capBytes
	}

	/** The kept answer to the request keyed `key`, as JSON. */
	get(key: string): string | undefined {
		return this.#answers.get(key)
	}

	/** Keeps `answer` under `key` unless one is kept there, then lets the oldest go until the cap holds. */
	keep(key: string, answer: string): void {
		const size = key.length + answer.length
		if (this.#answers.has(key) || size > this.capBytes) return
		this.#answers.set(key, answer)
		this.#bytes += size
		for (const [k, a] of this.#answers) {
			if (this.#bytes <= this.capBytes) break
			this.#answers.delete(k)
			this.#bytes -= k.length + a.length
		}
	}

	/** How much is kept, in the units of the cap. */
	get bytes(): number {
		return this.#bytes
	}
}

/**
 * `inner`, answering an `eth_getLogs` range from `kept` when it holds one, and keeping each answer whose range ends at
 * or below the endpoint's finalized block, read once per head it serves above every head before. Only a one-filter
 * request bounded by hex block numbers is kept, only once a head was served, and only a log list whose every log is
 * unremoved and inside the range: an error, l1-http's answer to a body over its cap included, is never kept. Keeping
 * holds up no answer: it waits on the finalized read after the answer is returned.
 */
export function keepingFinalLogs(inner: Transport, kept: KeptLogs): Transport {
	const keeper = finalKeeper(kept)
	return (args) => {
		const t = inner(args)
		const ask = t.request as (r: unknown, o?: unknown) => Promise<unknown>
		const read: FinalizedRead = (r) => ask(r)
		const request = (async (r: { method: string; params?: unknown }, options?: unknown) => {
			const range = r.method === "eth_getLogs" ? rangeOf(r.params) : undefined
			const hit = range && kept.get(range.key)
			if (hit !== undefined) return JSON.parse(hit)
			const answer = await ask(r, options)
			if (r.method === "eth_blockNumber") keeper.served(answer)
			if (range) keeper.keep(read, range, answer)
			return answer
		}) as typeof t.request
		return { ...t, request }
	}
}

/** One endpoint's highest served head, and what keeps an answer into `kept` once its range is final at that head. */
function finalKeeper(kept: KeptLogs) {
	const finalized = new FinalizedBlocks()
	let head: bigint | undefined
	return {
		served(answer: unknown): void {
			const h = headOf(answer)
			if (h !== undefined && (head === undefined || h > head)) head = h
		},
		keep(read: FinalizedRead, range: Range, answer: unknown): void {
			if (head === undefined || !logsInside(answer, range)) return
			const json = JSON.stringify(answer)
			void finalized.at(read, head).then((f) => {
				if (f !== undefined && range.to <= f) kept.keep(range.key, json)
			})
		},
	}
}
