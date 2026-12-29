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

/**
 * The range one `eth_getLogs` filter names by hex block numbers, keyed by its params; none for a tag, a block hash or a
 * range that ends before it starts.
 */
function rangeOf(params: unknown): Range | undefined {
	if (!Array.isArray(params) || params.length !== 1) return undefined
	const f = params[0] as { fromBlock?: unknown; toBlock?: unknown; blockHash?: unknown } | null
	if (typeof f !== "object" || f === null || f.blockHash !== undefined) return undefined
	const { fromBlock, toBlock } = f
	if (typeof fromBlock !== "string" || typeof toBlock !== "string" || !QUANTITY.test(fromBlock) || !QUANTITY.test(toBlock))
		return undefined
	const [from, to] = [BigInt(fromBlock), BigInt(toBlock)]
	return from <= to ? { key: JSON.stringify(params), from, to } : undefined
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
 * A pool client's answers to `eth_getLogs` ranges that end at or below a block its endpoint named finalized before they
 * were asked, which cannot change, so a discovery pass that starts again reads only the windows it holds no answer to.
 * In memory only, lost on reload. It holds at most `capBytes` of keys and answers and keeps nothing more once full: a
 * pass scans from its start, so the windows it keeps first are the ones a pass after it reads first, and only the rest
 * are read again. The one limit: an endpoint that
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

	/** Whether an answer under `key` could still be kept: none is kept there, and the key alone fits under the cap. */
	takes(key: string): boolean {
		return !this.#answers.has(key) && this.#bytes + key.length < this.capBytes
	}

	/** Keeps `answer` under `key` unless one is kept there or it would pass the cap. */
	keep(key: string, answer: string): void {
		const size = key.length + answer.length
		if (this.#answers.has(key) || this.#bytes + size > this.capBytes) return
		this.#answers.set(key, answer)
		this.#bytes += size
	}

	/** How much is kept, in the units of the cap. */
	get bytes(): number {
		return this.#bytes
	}
}

/**
 * `inner`, answering an `eth_getLogs` range from `kept` when it holds one, and keeping each answer whose range ends at
 * or below a finalized block the endpoint named in a read that had settled before the request was sent: an answer read
 * before its range was final may be from a fork that L1 later left. The finalized block is read once per head the
 * endpoint serves above every head before, and holds up no request: one sent before that read settles keeps nothing.
 * Only a one-filter request bounded by hex block numbers is kept, and only a log list whose every log is unremoved and
 * inside the range: an error, l1-http's answer to a body over its cap included, is never kept.
 */
export function keepingFinalLogs(inner: Transport, kept: KeptLogs): Transport {
	const final = finalBlocks()
	return (args) => {
		const t = inner(args)
		const ask = t.request as (r: unknown, o?: unknown) => Promise<unknown>
		const read: FinalizedRead = (r) => ask(r)
		const request = (async (r: { method: string; params?: unknown }, options?: unknown) => {
			const range = r.method === "eth_getLogs" ? rangeOf(r.params) : undefined
			const hit = range && kept.get(range.key)
			if (hit !== undefined) {
				;(options as { signal?: AbortSignal } | undefined)?.signal?.throwIfAborted()
				return JSON.parse(hit)
			}
			const finalAtSend = final.settled()
			const answer = await ask(r, options)
			if (r.method === "eth_blockNumber") final.served(read, answer)
			if (range && isFinal(range, finalAtSend) && kept.takes(range.key) && logsInside(answer, range))
				kept.keep(range.key, JSON.stringify(answer))
			return answer
		}) as typeof t.request
		return { ...t, request }
	}
}

const isFinal = (r: Range, finalized: bigint | undefined): boolean => finalized !== undefined && r.to <= finalized

/** The highest finalized block one endpoint named in a read that has settled, read once per head it serves above every head before. */
function finalBlocks() {
	const reads = new FinalizedBlocks()
	let highest: bigint | undefined
	return {
		settled: () => highest,
		served(read: FinalizedRead, answer: unknown): void {
			const head = headOf(answer)
			if (head === undefined) return
			void reads.at(read, head).then((f) => {
				if (f !== undefined && (highest === undefined || f > highest)) highest = f
			})
		},
	}
}
