/**
 * Reads pinned to a block hash on a load-balanced endpoint, whose backends may not have seen that block yet: such a read
 * fails rather than answers stale, and is read again for a while. Testnet-only; over `l1Read`'s transport, which retries
 * the same errors a few times per request, the two budgets multiply, bounded by {@link LAG_POLLS} reads of its own.
 */

/** Reads that a backend behind the run's confirmed sends answers stale are re-read this many times before the run stops. */
export const LAG_POLLS = 20

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * How a backend that lacks a block, or holds it off the canonical chain, refuses a read pinned to its hash: geth's and
 * reth's words, viem's `BlockNotFoundError`, and EIP-1898's `requireCanonical` refusal. Clients word the last one
 * differently, and none of these texts is a standard.
 */
const MISSING_BLOCK =
	/block not found|header (?:for hash \S+ )?not found|unknown block|not currently canonical|non-?canonical|block at (?:hash|number) \S+ could not be found/i
const REVERTED = new Set(["ContractFunctionRevertedError", "ExecutionRevertedError"])

/** Whether `e`, or an error it was caused by, says the backend lacks the block a read named; never for a revert. */
export function retryableRead(e: unknown): boolean {
	let missing = false
	for (let c: unknown = e, depth = 0; c !== undefined && c !== null && depth < 8; depth++) {
		const { name, message, details, cause } = c as { name?: unknown; message?: unknown; details?: unknown; cause?: unknown }
		if (typeof name === "string" && REVERTED.has(name)) return false
		missing ||= name === "BlockNotFoundError" || MISSING_BLOCK.test(`${String(message ?? c)} ${String(details ?? "")}`)
		c = cause
	}
	return missing
}

/**
 * `read`, again `pollMs` apart while it fails as {@link retryableRead}, at most `polls` times: a load-balanced endpoint
 * can route a read at a block hash to a backend that has not seen that block yet. A revert, a mismatch or any other
 * error is the answer, and is never read again.
 * @throws the last error
 */
export async function reread<T>(read: () => Promise<T>, pollMs = 3_000, polls = LAG_POLLS): Promise<T> {
	for (let poll = 1; ; poll++) {
		try {
			return await read()
		} catch (e) {
			if (poll >= polls || !retryableRead(e)) throw e
		}
		await sleep(pollMs)
	}
}
