/**
 * Stateless watches over the registry's lists, for `verify-deployment --bot` and the canary. Nothing in this
 * generation makes a birth, so its birth list stays empty: a record that declares one has a list the bot did not
 * build, whose labels spend without the pool's ASP listing them.
 */
import { BlockNumber } from "@aztec-labs/foundation/branded-types"
import type { AztecNode } from "@aztec-labs/stdlib/interfaces/client"
import { type AspSnapshot, assertRecordRoot, assertSizes, type RootRecord, SnapshotError, verifySnapshot } from "@pp/label-paths"
import { classPinsProblem } from "./class-pins"
import type { TestnetDeployment } from "./schema"

/**
 * Why the watch must not run on `d`: a file this tree did not make, whose generation may have made births. Undefined
 * for a file of this tree's classes.
 */
export async function olderGeneration(d: Pick<Required<TestnetDeployment>, "bridge" | "expected">): Promise<string | undefined> {
	const problem = await classPinsProblem(d)
	return problem && `the list watch reads this tree's generation only: ${problem}`
}

/**
 * Why `record` ends a check, once `s` is verified as its snapshot (its sequence, both roots from its leaves and both
 * lengths): a birth list declared. Undefined when the record declares none.
 * @throws SnapshotError when `s` is not `record`'s snapshot
 */
export function watchLists(record: RootRecord, s: AspSnapshot): string | undefined {
	if (s.sequence !== record.sequence) throw new SnapshotError("OutOfRange", "sequence")
	verifySnapshot(s)
	if (s.poolRoot !== record.poolRoot) throw new SnapshotError("RootMismatch", "poolRoot")
	if (s.birthRoot !== record.birthRoot) throw new SnapshotError("RootMismatch", "birthRoot")
	assertRecordRoot(record)
	assertSizes(record, s)
	if (record.birthRoot === 0n && record.birthSize === 0n) return undefined
	return `sequence ${record.sequence} declares a birth list of ${record.birthSize} under root 0x${record.birthRoot.toString(16)}, which nothing makes`
}

/** `record`'s lists as one report line's fields. */
export const watchFields = (record: RootRecord): Record<string, string | bigint> => ({
	sequence: record.sequence,
	poolSize: record.poolSize,
	birthRoot: `0x${record.birthRoot.toString(16)}`,
	birthSize: record.birthSize,
})

/** Whether the node still serves block `at.hash` at height `at.number`; false once a reorg replaced it or the node dropped it. */
export async function stillCanonical(node: Pick<AztecNode, "getBlockData">, at: { number: number; hash: string }): Promise<boolean> {
	const data = await node.getBlockData(BlockNumber(at.number))
	return data !== undefined && data.blockHash.toString().toLowerCase() === at.hash.toLowerCase()
}
