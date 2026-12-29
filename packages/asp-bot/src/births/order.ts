/** Where a judged event sits on the chain: its block, then its transaction's position in that block. */
export type Place = { block: number; txIndex: number }

/** A leaf at the earliest place that admits it. */
export type Placed = Place & { leaf: bigint }

/** Chain order, by block, then transaction, then leaf, so every scan of one chain ranks its births alike. */
export function chainOrder(a: Placed, b: Placed): number {
	if (a.block !== b.block) return a.block - b.block
	if (a.txIndex !== b.txIndex) return a.txIndex - b.txIndex
	return a.leaf < b.leaf ? -1 : a.leaf > b.leaf ? 1 : 0
}

/** Whether `a` comes before `b` on the chain, by block and then transaction. */
export const earlier = (a: Place, b: Place): boolean => a.block < b.block || (a.block === b.block && a.txIndex < b.txIndex)
