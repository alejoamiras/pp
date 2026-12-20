/** A request's wire form (`jsonStringify`'s JSON) as leaves, for tests that change one value of a request at a time. */

/** A wire leaf by its path; in a base64 buffer (a membership witness: its index, then each sibling), one 32-byte word. */
export type Leaf = { path: (string | number)[]; word?: number }

export const HEX = /^0x[0-9a-f]+$/i
export const DECIMAL = /^\d+$/

export const nameOf = ({ path, word }: Leaf) => path.join(".") + (word === undefined ? "" : `#${word}`)

/**
 * The wire leaves of a request. A string that is neither hex nor decimal must be base64 of whole 32-byte words, unless
 * its key is one of `words`, whose values are names.
 */
export function leaves(v: unknown, path: (string | number)[] = [], words: ReadonlySet<string> = new Set()): Leaf[] {
	if (typeof v === "string" && words.has(String(path.at(-1)))) return [{ path }]
	if (typeof v === "string" && !HEX.test(v) && !DECIMAL.test(v)) {
		const bytes = Buffer.from(v, "base64")
		if (bytes.length === 0 || bytes.toString("base64") !== v || bytes.length % 32 !== 0)
			throw new Error(`unscanned leaf ${path.join(".")}`)
		return Array.from({ length: bytes.length / 32 }, (_, word) => ({ path, word }))
	}
	if (v === null || typeof v !== "object") return [{ path }]
	return Object.entries(v).flatMap(([k, x]) => leaves(x, [...path, Array.isArray(v) ? Number(k) : k], words))
}

/** The value at `path` in `wire`, and a setter for it in place. */
export function slotOf(wire: unknown, path: Leaf["path"]) {
	let at = wire as Record<string | number, unknown>
	for (const k of path.slice(0, -1)) at = at[k] as Record<string | number, unknown>
	const k = path.at(-1)!
	return { value: at[k], set: (v: unknown) => (at[k] = v) }
}
