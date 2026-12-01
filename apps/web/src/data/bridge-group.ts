/**
 * Records grouped by their latest Ethereum transaction, for display: a batch shows as one group after
 * a reload. A record with no hash stands alone, and a claimed one has left the journal, so a group can
 * be smaller than its batch was. Claiming together after a reload goes by recipient (`claimSet`), not
 * by group.
 */
import type { Hash } from "viem"
import type { BridgedPick } from "./bridge-machine"
import type { AztecAddress, BridgeRecordView, PoolNoteView } from "./stack-types"

export interface BridgeGroup {
	l1TxHash: Hash | null
	records: readonly BridgeRecordView[]
}

/** In the order each group's first record comes; a record listed twice (by id) counts once. */
export function groupBridges(records: readonly BridgeRecordView[]): BridgeGroup[] {
	const groups: { l1TxHash: Hash | null; records: BridgeRecordView[] }[] = []
	const byHash = new Map<string, BridgeRecordView[]>()
	const seen = new Set<string>()
	for (const r of records) {
		if (seen.has(r.id)) continue
		seen.add(r.id)
		const key = r.l1TxHash?.toLowerCase()
		const group = key === undefined ? undefined : byHash.get(key)
		if (group) group.push(r)
		else {
			const fresh = [r]
			groups.push({ l1TxHash: r.l1TxHash ?? null, records: fresh })
			if (key !== undefined) byHash.set(key, fresh)
		}
	}
	return groups
}

/** Bridges to claim together after a reload: one recipient's, each a bridged pick of the note it spent. */
export interface ClaimSet {
	recipient: AztecAddress
	picks: readonly BridgedPick[]
	notes: readonly PoolNoteView[]
}

/**
 * The unclaimed bridges to `account` whose spent note the session lists (`noteOf`, read from the pool),
 * as picks whose claim is not known ready yet; `null` under two, where each record's own Open does.
 * A record whose note is not listed keeps its own Open, as a pick is keyed by its note's commitment.
 */
export function claimSet(
	bridges: readonly BridgeRecordView[],
	noteOf: ReadonlyMap<string, PoolNoteView>,
	account: AztecAddress | null,
): ClaimSet | null {
	if (account === null) return null
	const to = account.toLowerCase()
	const seen = new Set<string>()
	const picks: BridgedPick[] = []
	const notes: PoolNoteView[] = []
	for (const record of bridges) {
		const note = noteOf.get(record.id)
		if (!note || seen.has(record.id) || record.recipient.toLowerCase() !== to) continue
		seen.add(record.id)
		notes.push(note)
		const hash = record.l1TxHash ? { l1TxHash: record.l1TxHash } : {}
		picks.push({ note: note.commitment, amount: record.amount, state: "bridged", record, claim: "waiting", ...hash })
	}
	return picks.length < 2 ? null : { recipient: picks[0]?.record.recipient as AztecAddress, picks, notes }
}
