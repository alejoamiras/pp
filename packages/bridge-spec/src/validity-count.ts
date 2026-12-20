/**
 * How many logs an S1 publishes, from its list sizes alone. It imports nothing at run time: `aztec/` or
 * `@aztec-labs/constants` would put Barretenberg in the page's first load. `aztec/s1.test.ts` binds it to
 * `validityLogsV1` at every size.
 */
import type { VALIDITY_LISTS } from "./aztec/validity"

/** `encodeValidityPayloadV1`'s fields before its lists. */
const FIXED = 14
/** A private log's 16 fields, less its tag. */
const FIELDS_PER_LOG = 15

/** How many items each of an S1's lists holds. */
export type ValidityListCounts = { readonly [K in (typeof VALIDITY_LISTS)[number]["key"]]: number }

/**
 * The number of logs `validityLogsV1` emits for an S1 whose lists hold `counts` items: its header and its chunks.
 * The payload's size depends on nothing else.
 */
export function validityLogCountV1(counts: ValidityListCounts): number {
	const length = FIXED + 3 + counts.requiredNullifiers + counts.siloedNoteHashes + counts.exitMessageHashes
	return 1 + Math.ceil(length / FIELDS_PER_LOG)
}
