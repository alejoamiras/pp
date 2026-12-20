import { BlockHeader } from "@aztec-labs/stdlib/tx"

const U64_LIMIT = 2n ** 64n
const U128_LIMIT = 2n ** 128n
const count = (n: number) => Number.isSafeInteger(n) && n >= 0

/**
 * A block header whose every word hashes: the timestamp a u64, the gas fees u128s and each number a count.
 * `BlockHeader.schema` takes any bigint and number there, and hashing one out of range throws.
 */
export const BlockHeaderSchema = BlockHeader.schema.refine((h) => {
	const g = h.globalVariables
	const trees = [
		h.lastArchive,
		h.state.l1ToL2MessageTree,
		h.state.partial.noteHashTree,
		h.state.partial.nullifierTree,
		h.state.partial.publicDataTree,
	]
	return (
		g.timestamp >= 0n &&
		g.timestamp < U64_LIMIT &&
		[g.gasFees.feePerDaGas, g.gasFees.feePerL2Gas].every((fee) => fee >= 0n && fee < U128_LIMIT) &&
		[g.blockNumber, g.slotNumber, ...trees.map((t) => t.nextAvailableLeafIndex)].every((n) => count(Number(n)))
	)
}, "a block header word is out of its range")
