/** How long an L1 receipt wait may take and how often a client polls. */
export type ClientTiming = { readonly receiptTimeoutMs: number; readonly pollingIntervalMs: number }

/** A local chain's: blocks every second or so, so a receipt is due within two minutes. */
export const LOCAL_TIMING: ClientTiming = Object.freeze({ receiptTimeoutMs: 120_000, pollingIntervalMs: 1_000 })

/** A public chain's: 12 s slots, fee spikes and load-balanced endpoints. */
export const PUBLIC_CHAIN_TIMING: ClientTiming = Object.freeze({ receiptTimeoutMs: 600_000, pollingIntervalMs: 4_000 })

/**
 * How long one attempt at an L1 read through the bridge client or the page may run, its body included. The largest
 * honest answer is the block with its transactions that viem's receipt wait reads on each new block while a send is
 * pending, to spot a replacement: over 300 consecutive Sepolia blocks measured, at most 457 KB of JSON before gzip
 * (99th percentile 378 KB, median 150 KB). Then come a header (up to 15 KB), a bridge transaction's receipt (11.8 KB)
 * and log windows filtered by an indexed argument (the busier portal's whole unfiltered history is 6.2 KB). 10 s,
 * viem's default and so these reads' bound on the headers alone before, carries 1.25 MB at 1 Mbit/s, 2.7 times the
 * largest block: at that rate the 457 KB take 3.7 s, leaving 6.3 s for the endpoint's own latency. A receipt wait that
 * times out records the send `UNCERTAIN`.
 */
export const L1_READ_TIMEOUT_MS = 10_000

/**
 * A validated, frozen copy, so a caller cannot change a client's timing after construction.
 * @throws RangeError when either value is not a positive finite number.
 */
export function clientTiming(t: ClientTiming = LOCAL_TIMING): ClientTiming {
	for (const [name, v] of Object.entries({ receiptTimeoutMs: t.receiptTimeoutMs, pollingIntervalMs: t.pollingIntervalMs }))
		if (typeof v !== "number" || !Number.isFinite(v) || v <= 0)
			throw new RangeError(`${name} must be a positive finite number, got ${v}`)
	return Object.freeze({ receiptTimeoutMs: t.receiptTimeoutMs, pollingIntervalMs: t.pollingIntervalMs })
}
