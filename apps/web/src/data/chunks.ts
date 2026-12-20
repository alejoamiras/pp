import { validityLogCountV1 } from "@pp/bridge-spec"
import type { RagequitChunks } from "./stack-types"
import { BridgeFailure } from "./errors"
import { claimsPublishS1 } from "../target"

/** `burn_for_exit` consumes at most this many notes per call. */
export const MAX_NOTES_PER_BURN = 8

/** `sponsoredBatch`'s bound on app calls: the account entrypoint runs five, and the SponsoredFPC's payment is one. */
export const SPONSORED_CALLS_PER_TX = 4

/** Claims one sponsored transaction carries: one fewer where they publish an S1, whose `emit_validity` is an app call too. */
export const claimsPerTx = (publishS1: boolean): number => SPONSORED_CALLS_PER_TX - (publishS1 ? 1 : 0)

/** This build's `claimsPerTx`. */
export const CLAIMS_PER_TX = claimsPerTx(claimsPublishS1)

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

/** Labels one `transfer_private_labels` call pays: the token's `MAX_LABELS`. */
export const MAX_LABELS_PER_TX = 8

/**
 * Labels one transaction of exits or unshields spends, behind one sponsored payment: two to each pair call
 * (`exit_private_pair`, `unshield_pair`) and the rest to single calls (`inPairs`), at most one call each.
 */
export const MAX_EXIT_LABELS_PER_TX = SPONSORED_CALLS_PER_TX

/**
 * Whether one transaction of exits or unshields carries `parts`. Only the entrypoint's calls bind: four single calls
 * of 8 notes with change, in an account's first transaction, stay well inside the nullifier budget, and on the local
 * network they used 4 of 8 messages and 8 public calls. As two pair calls the same labels nullify the same notes
 * and use fewer messages and calls.
 */
export const exitFits = (parts: readonly PartShape[]): boolean => parts.length <= MAX_EXIT_LABELS_PER_TX

/**
 * Nullifiers one transaction may push before the kernels squash any: the PXE refuses past 64, the protocol's own
 * included. Two are kept for what the page cannot count: a cancellable entrypoint's own, an account instance
 * published in the same transaction, or one more note when a label's notes change between the page's last read and
 * the wallet's proof. Past the PXE's limit the wallet fails after the handoff, where the page cannot tell that
 * nothing was sent.
 */
export const TX_NULLIFIER_BUDGET = 62

/**
 * A wallet that deploys the account in its first send (Nulo) runs the constructor in it: the initialization
 * nullifier and the signing key's. The page cannot tell a first send, so every transaction counts them.
 */
export const ACCOUNT_INIT_NULLIFIERS = 2

/** What one label's part of a send spends: `notes` nullified, and whether it returns change, which costs no nullifier. */
export interface PartShape {
	notes: number
	change: 0 | 1
}

/**
 * The notes the token takes to pay `amount` (largest first, until covered, at most 8), or `null` when no
 * call can pay it: an amount of zero or less, or one `assertSpendable` refuses.
 */
export function partShape(noteValues: readonly bigint[], amount: bigint): PartShape | null {
	if (amount <= 0n) return null
	const sums = singleCallAmounts(noteValues)
	const at = sums.findIndex((sum) => sum >= amount)
	if (at < 0) return null
	return { notes: at + 1, change: (sums[at] as bigint) > amount ? 1 : 0 }
}

/**
 * Nullifiers a transaction pushes before squashing: the protocol's, the account's initialization (`init`), each
 * part's notes and its recipient note's, and the handshake registry's (`handshakes`). Change goes to its owner under
 * an address-derived secret, so it spends neither a nullifier nor a handshake.
 */
export const txNullifiers = (parts: readonly PartShape[], handshakes: number, init: number): number =>
	parts.reduce((sum, p) => sum + p.notes + 1, 1 + init + handshakes)

/**
 * At most one handshake nullifier per recipient delivery: a cold pair opens one each time, a pair whose handshake
 * has carried no send rotates once, a warm pair none. No granted call reads which, so each part counts one.
 */
export const worstHandshakes = (parts: readonly PartShape[]): number => parts.length

/**
 * Private logs one transaction may publish before squashing: the protocol's 64, less eight kept for what the page
 * cannot count, such as an account constructor's own in a first send. Unmeasured on Nulo; the margin is wide because
 * the nullifier rule binds first.
 */
export const TX_PRIVATE_LOG_BUDGET = 56

/**
 * Private logs a send of `parts` publishes at the worst handshakes: one per note written (the recipient's and any
 * change), one per recipient delivery that opens a handshake and one more for the first contact, then the S1 that
 * lists at most every nullifier and every note written. labelled_token's TXE test
 * `labels_eight_slots_first_contact_logs` measures the deliveries' share.
 */
export function txPrivateLogs(parts: readonly PartShape[]): number {
	const notes = parts.reduce((n, p) => n + 1 + p.change, 0)
	const handshakes = worstHandshakes(parts)
	const s1 = validityLogCountV1({
		requiredNullifiers: txNullifiers(parts, handshakes, ACCOUNT_INIT_NULLIFIERS),
		siloedNoteHashes: notes,
		exitMessageHashes: 0,
	})
	return notes + handshakes + (parts.length > 0 ? 1 : 0) + s1
}

/**
 * Whether one transaction carries `parts` at the worst handshakes and with the account's initialization. Nulo 1.3.0
 * builds a first send with its constructor, a non-cancellable entrypoint and no instance publication: the local
 * network lands the rule's ceiling shapes as a first transaction built that way, lands one nullifier more, and
 * refuses past the PXE's 64.
 */
export const fitsOneTx = (parts: readonly PartShape[]): boolean =>
	parts.length <= MAX_LABELS_PER_TX &&
	txNullifiers(parts, worstHandshakes(parts), ACCOUNT_INIT_NULLIFIERS) <= TX_NULLIFIER_BUDGET &&
	txPrivateLogs(parts) <= TX_PRIVATE_LOG_BUDGET

/**
 * One transaction's parts, each with its label's notes as read right before the send.
 * @throws `OVER_NOTE_CAP` when a label's notes cannot pay its part, then `OVER_TX_LIMIT` when the parts break the
 *   rule: a note spent since the plan can make a part take more notes
 */
export function assertOneTx(parts: readonly { notes: readonly bigint[]; amount: bigint }[]): void {
	const shapes = parts.map((p) => {
		const shape = partShape(p.notes, p.amount)
		if (shape === null) throw new BridgeFailure("OVER_NOTE_CAP")
		return shape
	})
	if (!fitsOneTx(shapes)) throw new BridgeFailure("OVER_TX_LIMIT")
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

/**
 * The calls of one exit or unshield transaction: `rows` in order, two to a pair call while their amounts total less
 * than 2^128, else one alone. A pair call sums its parts as a u128 before any write, so a total past it would fail in
 * the wallet, after the handoff.
 */
export function inPairs<T extends { amount: bigint }>(rows: readonly T[]): ([T] | [T, T])[] {
	const out: ([T] | [T, T])[] = []
	for (let i = 0; i < rows.length; ) {
		const [one, two] = [rows[i] as T, rows[i + 1]]
		const paired = two !== undefined && one.amount + two.amount < 1n << 128n
		out.push(paired ? [one, two] : [one])
		i += paired ? 2 : 1
	}
	return out
}

/** Notes `transfer_private_pair` spends across its two parts: the call's 16 nullifiers less its two deliveries'. */
export const SEND_PAIR_MAX_NOTES = 14

/** Notes two labels may hold for their send to go as a pair: one spare in each, for a note a send to self or a claim made elsewhere adds before the wallet's simulation. */
export const SEND_PAIR_HELD = SEND_PAIR_MAX_NOTES - 2

/**
 * Whether a two-label send goes through `transfer_private_pair` rather than `transfer_private_labels`: when the notes
 * each label holds, `held` as read right before the send, counted to at most 8, sum to at most `SEND_PAIR_HELD`.
 * A part takes a prefix of its label's notes, largest first, so it can need more than its label held only once a
 * note of that label arrives while others are spent before the wallet's simulation: a payment under the label, from
 * someone else or from this account's own send or claim elsewhere. The spare absorbs one such note in each label;
 * past it, the wallet refuses the pair after the handoff.
 */
export function sendsAsPair(held: readonly (readonly bigint[])[]): boolean {
	const most = (notes: readonly bigint[]) => Math.min(notes.filter((v) => v > 0n).length, MAX_NOTES_PER_BURN)
	return held.length === 2 && held.reduce((n, notes) => n + most(notes), 0) <= SEND_PAIR_HELD
}
