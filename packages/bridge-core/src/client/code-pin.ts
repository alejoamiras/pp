/**
 * Runtime code against a committed expectation. A contract's immutables are written into its runtime code at deploy,
 * so the same source gives different code per deployment; zeroing each immutable's bytes gives one hash for every
 * deployment of that source, and the zeroed bytes are the immutables' values, which the caller checks on their own.
 */
import { bytesToHex, type Hex, hexToBytes, keccak256 } from "viem"

/** Where one reference to an immutable sits in the runtime code: its first byte and its length (always 32). */
export type CodeRange = readonly [start: number, length: number]

/** A contract's runtime code with its immutables zeroed, as `scripts/expected-code.ts` writes it from forge's `out/`. */
export type ExpectedCode = {
	/** The runtime code's length in bytes. */
	length: number
	/** keccak256 of the runtime code with every range in `immutables` zeroed. */
	zeroedHash: Hex
	/** Each immutable by name, with every place the code reads it. */
	immutables: Record<string, CodeRange[]>
	/** Set on a mock: code a local stack deploys, which no other chain may be trusted to run. */
	localOnly?: true
}

/** `code` with every range of every immutable zeroed. */
export function zeroImmutables(code: Uint8Array, immutables: ExpectedCode["immutables"]): Uint8Array {
	const out = code.slice()
	for (const ranges of Object.values(immutables)) for (const [start, length] of ranges) out.fill(0, start, start + length)
	return out
}

/**
 * Each immutable's value in `code`, when `code` is `expected`'s: the same length, the same hash once zeroed, and every
 * reference to an immutable holding the same word. `undefined` when any of these fails.
 */
export function immutablesOf(code: Hex, expected: ExpectedCode): Record<string, Hex> | undefined {
	const bytes = hexToBytes(code)
	if (bytes.length !== expected.length) return undefined
	if (keccak256(zeroImmutables(bytes, expected.immutables)) !== expected.zeroedHash) return undefined
	const values: Record<string, Hex> = {}
	for (const [name, ranges] of Object.entries(expected.immutables)) {
		const words = new Set(ranges.map(([start, length]) => bytesToHex(bytes.subarray(start, start + length))))
		const [word] = words
		if (words.size !== 1 || word === undefined) return undefined
		values[name] = word
	}
	return values
}
