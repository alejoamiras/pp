import { boundedHttp } from "@pp/l1-http"
import type { Transport } from "viem"
import { recordingHeads, type ServedHeads } from "./discovery.ts"

/**
 * How long one attempt at an Ethereum read may run, its body included. The largest honest answer on the discovery path
 * is one log window (`L1_LOG_WINDOW` blocks, the SDK's chunk): about 750 B of JSON per log, measured, so 30 s at
 * 1 Mbit/s carries about 5,000 logs in one window, against 42 (31 KB) in the testnet pool's largest 10,000-block
 * window; every other read is a few KB.
 */
export const L1_REQUEST_TIMEOUT_MS = 30_000

export type L1Timing = { timeout?: number; retryCount?: number; maxRetryAfterS?: number }

/**
 * The pool's Ethereum reads: `boundedHttp` at `url` within {@link L1_REQUEST_TIMEOUT_MS} per attempt, recording every
 * head served into `heads`. `timing` overrides the timeout, viem's retry count and the Retry-After bound, for tests.
 */
export function l1Transport(url: string, heads: ServedHeads, timing: L1Timing = {}): Transport {
	const { timeout = L1_REQUEST_TIMEOUT_MS, retryCount, maxRetryAfterS } = timing
	return recordingHeads(boundedHttp(url, { timeout, retryCount, maxRetryAfterS }), heads)
}
