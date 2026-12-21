import { boundedHttp } from "@pp/l1-http"
import type { Transport } from "viem"
import { recordingHeads, type ServedHeads } from "./discovery.ts"

/**
 * How long one attempt at an Ethereum read may run, its body included. The largest answers on the discovery path are
 * log reads: a window's answer is held to 10 MiB, past which the SDK splits the window, and one block's to 128 MiB
 * (`MAX_LOGS_BODY_BYTES`). 30 s carries 10 MiB at about 3 Mbit/s and a full 200M-gas block's logs (at most 83 MB) at
 * about 22 Mbit/s; on a slower link such a read times out, which viem retries and the SDK does not split. Every other
 * read is a few KB.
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
