/**
 * What a request's strings may be before any parser converts them. The SDK's schemas take hex of any length, decimal
 * where hex is meant, and decimals of any length, and converting a decimal costs time that grows faster than its length.
 */
import { schemas } from "@aztec-labs/foundation/schemas"
import { BlockHeader } from "@aztec-labs/stdlib/tx"
import { z } from "zod"

/**
 * The longest string a request legitimately holds: an L1→L2 membership witness, base64 of its index and 36 siblings,
 * 1580 characters on the largest settle request and on a validity request with every part. The margin to 2048 is for
 * nothing a request carries today.
 */
export const MAX_WIRE_STRING = 2048

/**
 * Whether no string anywhere in `v`, keys included, is longer than `MAX_WIRE_STRING`. A loop over an explicit stack:
 * neither nesting nor a long array costs call stack.
 */
function stringsFit(v: unknown): boolean {
	const pending = [v]
	while (pending.length > 0) {
		const x = pending.pop()
		if (typeof x === "string" && x.length > MAX_WIRE_STRING) return false
		if (x === null || typeof x !== "object") continue
		for (const [key, y] of Object.entries(x)) {
			if (key.length > MAX_WIRE_STRING) return false
			pending.push(y)
		}
	}
	return true
}

/** `schema`, run only on a request holding no string longer than `MAX_WIRE_STRING`, at any path or in any spelling. */
export const withFittingStrings = <S extends z.ZodType>(schema: S) =>
	z.unknown().refine(stringsFit, `a string is longer than ${MAX_WIRE_STRING} characters`).pipe(schema)

/** `bytes` of hex in exactly `2 * bytes` digits behind `0x`, the width `jsonStringify` writes; case changes no value. */
export const canonical = (bytes: number, field: string) =>
	z.string().regex(new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`), `${field} must be ${bytes} bytes of hex`)

export const fr = canonical(32, "a field").pipe(schemas.Fr)
export const fq = canonical(32, "an Fq").pipe(schemas.Fq)

/** A decimal of at most `digits` digits and no leading zero, refused before anything converts it. */
export const decimalOf = (digits: number) =>
	z.string().regex(new RegExp(`^(0|[1-9][0-9]{0,${digits - 1}})$`), `a decimal of at most ${digits} digits`)

const U64_LIMIT = 2n ** 64n
const U128_LIMIT = 2n ** 128n
const digitsBelow = (limit: bigint) => String(limit - 1n).length
const count = (n: number) => Number.isSafeInteger(n) && n >= 0

/** A header path as one string no key's own characters can forge, as a key holding a dot could forge a joined path. */
const pathOf = (keys: readonly string[]) => JSON.stringify(keys)
/** The paths of the header's decimal words, each held to its width's digits below; every other header string is hex. */
const DECIMAL_PATHS = new Set(
	[
		["globalVariables", "timestamp"],
		["globalVariables", "gasFees", "feePerDaGas"],
		["globalVariables", "gasFees", "feePerL2Gas"],
	].map(pathOf),
)
/** The one header string that is an L1 address rather than a field. */
const ADDRESS_PATH = pathOf(["globalVariables", "coinbase"])
/** A field's hex and an L1 address's, each in the width `jsonStringify` writes; case changes no value. */
const FIELD_HEX = /^0x[0-9a-fA-F]{64}$/
const ADDRESS_HEX = /^0x[0-9a-fA-F]{40}$/

/** Whether every string in `header` has the form its full path calls for, keys `z.looseObject` keeps included. */
function headerStringsCanonical(header: unknown): boolean {
	const pending: [readonly string[], unknown][] = [[[], header]]
	while (pending.length > 0) {
		const [keys, x] = pending.pop()!
		const path = pathOf(keys)
		const hex = path === ADDRESS_PATH ? ADDRESS_HEX : FIELD_HEX
		if (typeof x === "string" && !DECIMAL_PATHS.has(path) && !hex.test(x)) return false
		if (x !== null && typeof x === "object") for (const [k, y] of Object.entries(x)) pending.push([[...keys, k], y])
	}
	return true
}

/** A tree snapshot whose leaf count is a number, the only form the SDK writes. */
const snapshot = z.looseObject({ nextAvailableLeafIndex: z.number() })

/** The header's words held to their spellings and widths before `BlockHeader.schema` converts any of them. */
const headerWords = z
	.looseObject({
		lastArchive: snapshot,
		state: z.looseObject({
			l1ToL2MessageTree: snapshot,
			partial: z.looseObject({ noteHashTree: snapshot, nullifierTree: snapshot, publicDataTree: snapshot }),
		}),
		globalVariables: z.looseObject({
			slotNumber: z.string(),
			timestamp: decimalOf(digitsBelow(U64_LIMIT)),
			gasFees: z.looseObject({ feePerDaGas: decimalOf(digitsBelow(U128_LIMIT)), feePerL2Gas: decimalOf(digitsBelow(U128_LIMIT)) }),
		}),
	})
	.refine(headerStringsCanonical, "a header string is not the decimal or hex its path calls for")

/**
 * A block header whose every word hashes: the timestamp a u64, the gas fees u128s and each number a count.
 * `BlockHeader.schema` takes any bigint and number there, and hashing one out of range throws.
 */
export const BlockHeaderSchema = headerWords.pipe(BlockHeader.schema).refine((h) => {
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
