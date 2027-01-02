import { type AspSnapshot, checkSnapshotFields, MAX_LEAVES, SnapshotError, verifySnapshot } from "./snapshot"

const KEYS = ["poolLeaves", "poolRoot", "sequence"]
// p has 77 decimal digits; the cap keeps a hostile body from feeding BigInt a megabyte string.
const DECIMAL = /^(0|[1-9][0-9]{0,77})$/

function decimal(v: unknown, field: string): bigint {
	if (typeof v !== "string" || !DECIMAL.test(v)) throw new SnapshotError("Malformed", field)
	return BigInt(v)
}

function decimals(v: unknown, field: string): bigint[] {
	if (!Array.isArray(v)) throw new SnapshotError("Malformed", field)
	if (v.length > MAX_LEAVES) throw new SnapshotError("TooManyLeaves", field)
	return v.map((x, i) => decimal(x, `${field}[${i}]`))
}

function decode(json: unknown): AspSnapshot {
	if (typeof json !== "object" || json === null || Array.isArray(json)) throw new SnapshotError("Malformed", "snapshot")
	const o = json as Record<string, unknown>
	if (Object.keys(o).sort().join() !== KEYS.join()) throw new SnapshotError("Malformed", "keys")
	return {
		sequence: decimal(o.sequence, "sequence"),
		poolRoot: decimal(o.poolRoot, "poolRoot"),
		poolLeaves: decimals(o.poolLeaves, "poolLeaves"),
	}
}

/** Strict: exactly the three keys, every number a decimal string. Verifies the root before returning. */
export function parseAspSnapshot(json: unknown): AspSnapshot {
	const s = decode(json)
	verifySnapshot(s)
	return s
}

/**
 * `parseAspSnapshot` without the root checks: it builds no tree, so its roots are only declared.
 * Pass the result to `LabelPathCache.verify`, or to `LabelPathCache.check`, which checks the list
 * against its root before `ACTIVE` or `ABSENT`.
 */
export function parseAspSnapshotUnverified(json: unknown): AspSnapshot {
	const s = decode(json)
	checkSnapshotFields(s)
	return s
}

/** The wire form `parseAspSnapshot` reads back; refuses a snapshot that does not verify. */
export function serializeAspSnapshot(s: AspSnapshot): string {
	verifySnapshot(s)
	return JSON.stringify({
		sequence: s.sequence.toString(),
		poolRoot: s.poolRoot.toString(),
		poolLeaves: s.poolLeaves.map(String),
	})
}
