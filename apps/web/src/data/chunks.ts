import type { RagequitChunks } from "./stack-types"
import { BridgeFailure } from "./errors"

/** `burn_for_exit` consumes at most this many notes per call. */
export const MAX_NOTES_PER_BURN = 8

/** App calls one sponsored transaction carries: the account entrypoint runs five, and the SponsoredFPC's payment is one. */
export const SPONSORED_CALLS_PER_TX = 4

const desc = (a: bigint, b: bigint) => (a > b ? -1 : a < b ? 1 : 0)

/**
 * Exact ragequit chunks, as `burn_for_exit` consumes them: it sorts the label's notes largest first and
 * takes them until the sum reaches the amount, at most 8 per call, so each chunk is a descending prefix
 * of the notes left. With no amount, the whole balance; with one, the prefix summing to it exactly, or
 * `NO_EXACT_CHUNKS` ([10, 6, 4] with 6 is refused: the contract would take the 10).
 */
export const ragequitChunks: RagequitChunks = (noteValues, amount) => {
	const sorted = noteValues.filter((v) => v > 0n).sort(desc)
	let take = sorted.length
	if (amount !== undefined) {
		let sum = 0n
		take = -1
		for (let i = 0; i < sorted.length && sum < amount; i++) {
			sum += sorted[i] ?? 0n
			if (sum === amount) take = i + 1
		}
		if (amount <= 0n || take < 0) throw new BridgeFailure("NO_EXACT_CHUNKS")
	}
	const chunks: bigint[] = []
	for (let i = 0; i < take; i += MAX_NOTES_PER_BURN)
		chunks.push(sorted.slice(i, Math.min(i + MAX_NOTES_PER_BURN, take)).reduce((a, b) => a + b, 0n))
	return chunks
}

/**
 * The most one spend (send or unshield) can move: the token nullifies at most the label's 8 largest
 * notes and keeps the excess as change. Above it, the wallet's simulation fails after the handoff,
 * where the page cannot tell that nothing was sent.
 */
export const spendCap = (noteValues: readonly bigint[]): bigint => singleCallAmounts(noteValues).at(-1) ?? 0n

/** @throws `OVER_NOTE_CAP` when one spend cannot move `amount` out of these notes. */
export function assertSpendable(noteValues: readonly bigint[], amount: bigint): void {
	if (amount > spendCap(noteValues)) throw new BridgeFailure("OVER_NOTE_CAP")
}

/**
 * Every amount one call can take exactly: the sums of the 1 to 8 largest notes, up to the first that overflows the
 * token's u128 total. The wallet reports the notes, so their sum is not bounded by what the chain holds.
 */
export function singleCallAmounts(noteValues: readonly bigint[]): bigint[] {
	const sorted = noteValues.filter((v) => v > 0n).sort(desc)
	const out: bigint[] = []
	let sum = 0n
	for (const v of sorted.slice(0, MAX_NOTES_PER_BURN)) {
		sum += v
		if (sum >= 1n << 128n) break
		out.push(sum)
	}
	return out
}
