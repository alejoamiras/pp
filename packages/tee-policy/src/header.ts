import { BlockHeader } from "@aztec-labs/stdlib/tx"
import { z } from "zod"

/**
 * A decimal of at most `digits` digits, refused before anything converts it: converting a decimal costs time that grows
 * faster than its length, so a schema that converts first pays for any length a request sends.
 */
export const decimalOf = (digits: number) =>
	z.string().regex(new RegExp(`^(0|[1-9][0-9]{0,${digits - 1}})$`), `a decimal of at most ${digits} digits`)

const U64_LIMIT = 2n ** 64n
const U128_LIMIT = 2n ** 128n
const digitsBelow = (limit: bigint) => String(limit - 1n).length
const count = (n: number) => Number.isSafeInteger(n) && n >= 0

/** The header's decimal words, held to their widths' digits before `BlockHeader.schema` converts them. */
const headerDecimals = z.looseObject({
	globalVariables: z.looseObject({
		timestamp: decimalOf(digitsBelow(U64_LIMIT)),
		gasFees: z.looseObject({ feePerDaGas: decimalOf(digitsBelow(U128_LIMIT)), feePerL2Gas: decimalOf(digitsBelow(U128_LIMIT)) }),
	}),
})

/**
 * A block header whose every word hashes: the timestamp a u64, the gas fees u128s and each number a count.
 * `BlockHeader.schema` takes any bigint and number there, and hashing one out of range throws.
 */
export const BlockHeaderSchema = headerDecimals.pipe(BlockHeader.schema).refine((h) => {
	const g = h.globalVariables
	const trees = [
		h.lastArchive,
		h.state.l1ToL2MessageTree,
		h.state.partial.noteHashTree,
		h.state.partial.nullifierTree,
		h.state.partial.publicDataTree,
	]
	return (
		g.timestamp < U64_LIMIT &&
		[g.gasFees.feePerDaGas, g.gasFees.feePerL2Gas].every((fee) => fee < U128_LIMIT) &&
		[g.blockNumber, g.slotNumber, ...trees.map((t) => t.nextAvailableLeafIndex)].every((n) => count(Number(n)))
	)
}, "a block header word is out of its range")
