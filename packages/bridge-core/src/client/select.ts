import type { PoolNoteView } from "@pp/pool-client"
import type { Address } from "viem"

/**
 * Most notes one bridge spends: one Aztec transaction carries 4 app calls beside the sponsor's fee
 * call (the account entrypoint's limit is 5), and the claims of one bridge go in one transaction.
 */
export const MAX_BATCH = 4

/** One note to spend: its commitment and the amount it bridges, at most its value. */
export type BridgePick = { note: bigint; amount: bigint }

/** A note this bridge cannot spend, and why. Spent, exited and empty notes are left out silently. */
export type Left = { note: bigint; why: "not-approved" | "other-asset" | "busy" | "over-batch" }

export type Selection =
	| { ok: true; picks: readonly BridgePick[]; left: readonly Left[] }
	| { ok: false; code: "INVALID_AMOUNT" | "NOTHING_BRIDGEABLE" | "OVER_BRIDGEABLE"; max: bigint; left: readonly Left[] }

/**
 * `busy` holds the commitments another bridge holds or may still land; `capacity` is the portal's
 * remaining lifetime cap, read live; `maxBatch` is the deployment's, clamped to 1..`MAX_BATCH`.
 */
export type SelectionInput = {
	notes: readonly PoolNoteView[]
	asset: Address
	busy: ReadonlySet<bigint>
	capacity: bigint
	maxBatch: number
}

type Sorted = { usable: readonly PoolNoteView[]; left: readonly Left[] }

const SILENT: ReadonlySet<PoolNoteView["status"]> = new Set(["spent", "exited"])

const batchOf = (n: number) => (Number.isInteger(n) && n >= 1 ? Math.min(n, MAX_BATCH) : 1)

const byValueDesc = (a: PoolNoteView, b: PoolNoteView) =>
	a.value === b.value ? (a.commitment < b.commitment ? -1 : 1) : a.value > b.value ? -1 : 1

const sum = (xs: readonly PoolNoteView[]) => xs.reduce((t, n) => t + n.value, 0n)

function reasonOf(n: PoolNoteView, i: SelectionInput): Left["why"] | null {
	if (n.asset.toLowerCase() !== i.asset.toLowerCase()) return "other-asset"
	if (n.status === "exiting" || i.busy.has(n.commitment)) return "busy"
	if (n.status !== "approved") return "not-approved"
	return null
}

/** The usable notes, largest first with ties by commitment, and the rest with their reasons, in input order. */
function sortNotes(i: SelectionInput): Sorted {
	const seen = new Set<bigint>()
	const usable: PoolNoteView[] = []
	const left: Left[] = []
	for (const n of i.notes) {
		if (seen.has(n.commitment) || SILENT.has(n.status) || n.value <= 0n) continue
		seen.add(n.commitment)
		const why = reasonOf(n, i)
		if (why) left.push({ note: n.commitment, why })
		else usable.push(n)
	}
	usable.sort(byValueDesc)
	const cap = batchOf(i.maxBatch)
	for (const n of usable.slice(cap)) left.push({ note: n.commitment, why: "over-batch" })
	return { usable: usable.slice(0, cap), left }
}

const maxOf = (i: SelectionInput, s: Sorted) => {
	const m = sum(s.usable)
	const c = i.capacity > 0n ? i.capacity : 0n
	return m < c ? m : c
}

/** The most one bridge can carry: the `maxBatch` largest usable notes, capped by `capacity`. */
export function bridgeableMax(i: SelectionInput): bigint {
	return maxOf(i, sortNotes(i))
}

/**
 * The fewest notes that cover `amount`, deterministically: the largest `k − 1` whole, then the
 * smallest remaining note that covers the rest. Never throws; the same input gives the same picks.
 */
export function selectBridgeNotes(i: SelectionInput, amount: bigint): Selection {
	const s = sortNotes(i)
	const max = maxOf(i, s)
	if (amount <= 0n) return { ok: false, code: "INVALID_AMOUNT", max, left: s.left }
	if (max === 0n) return { ok: false, code: "NOTHING_BRIDGEABLE", max, left: s.left }
	if (amount > max) return { ok: false, code: "OVER_BRIDGEABLE", max, left: s.left }
	let k = 1
	while (sum(s.usable.slice(0, k)) < amount) k++
	const whole = s.usable.slice(0, k - 1)
	const rest = amount - sum(whole)
	const last = s.usable
		.slice(k - 1)
		.filter((n) => n.value >= rest)
		.reduce((a, b) => (b.value < a.value ? b : a))
	return {
		ok: true,
		picks: [...whole.map((n) => ({ note: n.commitment, amount: n.value })), { note: last.commitment, amount: rest }],
		left: s.left,
	}
}
