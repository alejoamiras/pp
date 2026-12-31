/**
 * Stateless checks of the registry's pool list, for `verify-deployment --bot` and the canary: the bot's snapshot is the
 * record's, by sequence, root and length, and the record's root is the one the registry stores for that list.
 */
import { BlockNumber } from "@aztec-labs/foundation/branded-types"
import type { AztecNode } from "@aztec-labs/stdlib/interfaces/client"
import { type AspSnapshot, assertRecordRoot, assertSizes, type RootRecord, SnapshotError, verifySnapshot } from "@pp/label-paths"
import { classPinsProblem } from "./class-pins"
import type { TestnetDeployment } from "./schema"

/**
 * Why the watch must not run on `d`: a file this tree did not make, by its token class or hub, whose classes this tree's
 * readers do not lay out. Undefined for a file of this tree's classes.
 */
export async function olderGeneration(d: Pick<Required<TestnetDeployment>, "bridge" | "expected">): Promise<string | undefined> {
	const problem = await classPinsProblem(d)
	return problem && `the list watch reads this tree's generation only: ${problem}`
}

/**
 * Throws a `SnapshotError` unless `s` is `record`'s snapshot: its sequence, its pool root rebuilt from its leaves and
 * equal to the record's, the record's root the registry's for that pool root, and the list of the record's length.
 */
export function watchLists(record: RootRecord, s: AspSnapshot): void {
	if (s.sequence !== record.sequence) throw new SnapshotError("OutOfRange", "sequence")
	verifySnapshot(s)
	if (s.poolRoot !== record.poolRoot) throw new SnapshotError("RootMismatch", "poolRoot")
	assertRecordRoot(record)
	assertSizes(record, s)
}

/** `record`'s list as one report line's fields. */
export const watchFields = (record: RootRecord): Record<string, bigint> => ({
	sequence: record.sequence,
	poolSize: record.poolSize,
})

/** Whether the node still serves block `at.hash` at height `at.number`; false once a reorg replaced it or the node dropped it. */
export async function stillCanonical(node: Pick<AztecNode, "getBlockData">, at: { number: number; hash: string }): Promise<boolean> {
	const data = await node.getBlockData(BlockNumber(at.number))
	return data !== undefined && data.blockHash.toString().toLowerCase() === at.hash.toLowerCase()
}
