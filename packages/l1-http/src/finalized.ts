import { hexToBigInt } from "viem"

/** The one read {@link FinalizedBlocks} makes: the endpoint's `eth_getBlockByNumber("finalized", false)`. */
export type FinalizedRead = (args: { method: "eth_getBlockByNumber"; params: ["finalized", false] }) => Promise<unknown>

/** L1's finalized block as the endpoint names it; `undefined` when it refuses the read or names none. */
export async function finalizedBlock(request: FinalizedRead): Promise<bigint | undefined> {
	try {
		const block = (await request({ method: "eth_getBlockByNumber", params: ["finalized", false] })) as { number?: unknown } | null
		return typeof block?.number === "string" ? hexToBigInt(block.number as `0x${string}`) : undefined
	} catch {
		return undefined
	}
}

/**
 * One endpoint's finalized block, read at most once per head above every head it was asked at before, and never past
 * the head it is asked at. A read that misses leaves none until a higher head.
 */
export class FinalizedBlocks {
	#final?: { head: bigint; read: Promise<bigint | undefined> }

	at(request: FinalizedRead, head: bigint): Promise<bigint | undefined> {
		if (!this.#final || head > this.#final.head) this.#final = { head, read: finalizedBlock(request) }
		return this.#final.read.then((f) => (f === undefined || f < head ? f : head))
	}
}
