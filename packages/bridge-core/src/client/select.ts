import type { PoolNoteView } from "@pp/pool-client"
import type { Address } from "viem"
import { splitWithoutDraining, undrainedMax } from "./shares"

/**
 * Most notes one bridge spends: one Aztec transaction carries 4 app calls beside the sponsor's fee
 * call (the account entrypoint's limit is 5), and the claims of one bridge go in one transaction.
 */
export const MAX_BATCH = 4

/** One note to spend: its commitment and the amount it bridges, at most its value. */
export type BridgePick = { note: bigint; amount: bigint }

/** A note this bridge cannot spend, and why. Spent, exited and empty notes are left out silently. */
export type Left = { note: bigint; why: "not-approved" | "other-asset" | "busy" | "over-batch" }

/**
 * `exposed`: the picks that take more than their note's room, each a public amount at or near that note's whole value,
 * which can tie the bridge to the deposit that made it; empty unless `amount` is past `undrained`, the most this
 * bridge moves without one.
 */
export type Selection =
	| { ok: true; picks: readonly BridgePick[]; left: readonly Left[]; exposed: readonly bigint[]; undrained: bigint }
	| { ok: false; code: "INVALID_AMOUNT" | "NOTHING_BRIDGEABLE" | "OVER_BRIDGEABLE"; max: bigint; left: readonly Left[] }

/**
 * `busy` holds the commitments another bridge holds or may still land; `maxBatch` is the
 * deployment's, clamped to 1..`MAX_BATCH`. `room` is the most a pick takes from a note while leaving change
 * (`roomOf`), the same for a note each time it is asked, so a selection made again picks alike.
 */
export type SelectionInput = {
	notes: readonly PoolNoteView[]
	asset: Address
	busy: ReadonlySet<bigint>
	maxBatch: number
	room(note: PoolNoteView): bigint
}

/** Every usable note, largest first with ties by commitment; the others with their reasons, in input order. */
type Sorted = { usable: readonly PoolNoteView[]; cap: number; unusable: readonly Left[] }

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

function sortNotes(i: SelectionInput): Sorted {
	const seen = new Set<bigint>()
	const usable: PoolNoteView[] = []
	const unusable: Left[] = []
	for (const n of i.notes) {
		if (seen.has(n.commitment) || SILENT.has(n.status) || n.value <= 0n) continue
		seen.add(n.commitment)
		const why = reasonOf(n, i)
		if (why) unusable.push({ note: n.commitment, why })
		else usable.push(n)
	}
	return { usable: usable.sort(byValueDesc), cap: batchOf(i.maxBatch), unusable }
}

/** `unusable`, then the usable notes past the `cap` largest, except those picked anyway. */
const leftOf = (s: Sorted, picked: ReadonlySet<bigint> = new Set()): Left[] => [
	...s.unusable,
	...s.usable.slice(s.cap).flatMap((n): Left[] => (picked.has(n.commitment) ? [] : [{ note: n.commitment, why: "over-batch" }])),
]

const maxOf = (s: Sorted) => sum(s.usable.slice(0, s.cap))

/** The most one bridge can carry: the `maxBatch` largest usable notes. */
export function bridgeableMax(i: SelectionInput): bigint {
	return maxOf(sortNotes(i))
}

/**
 * The picks for `amount`, deterministically: the fewest notes whose room covers it, sharing it evenly up to their
 * room, so no pick takes all, or nearly all, of a note; past what the room of `maxBatch` notes covers, the fewest notes among the
 * largest are exposed (`splitWithoutDraining`). Picks run largest note first. Never throws; the same input gives the
 * same picks.
 */
export function selectBridgeNotes(i: SelectionInput, amount: bigint): Selection {
	const s = sortNotes(i)
	const max = maxOf(s)
	if (amount <= 0n) return { ok: false, code: "INVALID_AMOUNT", max, left: leftOf(s) }
	if (max === 0n) return { ok: false, code: "NOTHING_BRIDGEABLE", max, left: leftOf(s) }
	if (amount > max) return { ok: false, code: "OVER_BRIDGEABLE", max, left: leftOf(s) }
	const sources = s.usable.map((n) => ({ value: n.value, room: i.room(n) }))
	const pays = splitWithoutDraining(sources, amount, s.cap)
	const picked = s.usable.flatMap((n, j) => {
		const amount = pays[j] ?? 0n
		return amount > 0n ? [{ note: n.commitment, amount, exposed: amount > (sources[j]?.room ?? 0n) }] : []
	})
	return {
		ok: true,
		picks: picked.map(({ note, amount }) => ({ note, amount })),
		left: leftOf(s, new Set(picked.map((p) => p.note))),
		exposed: picked.flatMap((p) => (p.exposed ? [p.note] : [])),
		undrained: undrainedMax(sources, s.cap),
	}
}
