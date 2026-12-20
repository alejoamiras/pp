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

/** What a header string at a path must be, where it is not a field's hex. */
type Rule = "decimal" | "address"
type Paths = ReadonlyMap<string, Paths | Rule>

/**
 * The header paths whose strings are not a field's hex, by exact key: the decimal words, held to their widths' digits
 * below, and the coinbase, an L1 address. Every other header string is a field's hex.
 */
const SPECIAL: Paths = new Map<string, Paths | Rule>([
	[
		"globalVariables",
		new Map<string, Paths | Rule>([
			["timestamp", "decimal"],
			["coinbase", "address"],
			[
				"gasFees",
				new Map<string, Rule>([
					["feePerDaGas", "decimal"],
					["feePerL2Gas", "decimal"],
				]),
			],
		]),
	],
])
/** A field's hex in the width `jsonStringify` writes; case changes no field's value. */
const FIELD_HEX = /^0x[0-9a-fA-F]{64}$/
/** An L1 address as `jsonStringify` writes it, lower case: the SDK reads a mixed-case one as a checksum. */
const ADDRESS_HEX = /^0x[0-9a-f]{40}$/

/**
 * Whether every string in `header` has the form its path calls for, every own key included. The walk follows
 * `SPECIAL` by exact key while it can and holds every other string to a field's hex, so it is linear in the header's
 * size however long or deep its keys.
 */
function headerStringsCanonical(header: unknown): boolean {
	const pending: [Paths | Rule | undefined, unknown][] = [[SPECIAL, header]]
	while (pending.length > 0) {
		const [at, x] = pending.pop()!
		if (typeof x === "string" && !stringFits(at, x)) return false
		if (x !== null && typeof x === "object") for (const [k, y] of Object.entries(x)) pending.push([below(at, k), y])
	}
	return true
}

/** Whether `x` has the form `at` calls for; a decimal word's digits are its own schema's to bound. */
const stringFits = (at: Paths | Rule | undefined, x: string): boolean =>
	at === "decimal" || (at === "address" ? ADDRESS_HEX : FIELD_HEX).test(x)

/** Where key `k` under `at` leads in `SPECIAL`, if anywhere. */
const below = (at: Paths | Rule | undefined, k: string): Paths | Rule | undefined => (typeof at === "object" ? at.get(k) : undefined)

/** A tree snapshot whose leaf count is a number, the only form the SDK writes. */
const snapshot = z.looseObject({ nextAvailableLeafIndex: z.number() })

/**
 * The header's words held to their spellings and widths before `BlockHeader.schema` converts any of them. The strings
 * are walked on the raw value, since `z.looseObject` drops an own `__proto__` key before a refinement would see it.
 */
const headerWords = z
	.unknown()
	.refine(headerStringsCanonical, "a header string is not the decimal or hex its path calls for")
	.pipe(
		z.looseObject({
			lastArchive: snapshot,
			state: z.looseObject({
				l1ToL2MessageTree: snapshot,
				partial: z.looseObject({ noteHashTree: snapshot, nullifierTree: snapshot, publicDataTree: snapshot }),
			}),
			globalVariables: z.looseObject({
				slotNumber: z.string(),
				timestamp: decimalOf(digitsBelow(U64_LIMIT)),
				gasFees: z.looseObject({
					feePerDaGas: decimalOf(digitsBelow(U128_LIMIT)),
					feePerL2Gas: decimalOf(digitsBelow(U128_LIMIT)),
				}),
			}),
		}),
	)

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
