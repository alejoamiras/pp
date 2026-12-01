/**
 * Records grouped by their latest Ethereum transaction, for display only: a batch shows as one group
 * after a reload. Nothing here decides an action; each record keeps its own. A record with no hash
 * stands alone, and a claimed one has left the journal, so a group can be smaller than its batch was.
 */
import type { Hash } from "viem"
import type { BridgeRecordView } from "./stack-types"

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
