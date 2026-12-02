/**
 * Stateless watches over the registry's two lists, for `verify-deployment --bot` and the canary. With one
 * root, either list admits any label, so a revoked pool label put into the birth list spends again: no
 * check here can see that, since the pool list it left is gone. Seeing it needs an archive of every pool
 * list.
 */
import { type AbiType, EventSelector } from "@aztec-labs/aztec.js/abi"
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import type { EventCursor } from "@aztec-labs/aztec.js/events"
import { BlockNumber } from "@aztec-labs/foundation/branded-types"
import type { EventMetadataDefinition } from "@aztec-labs/stdlib/abi"
import { BlockHash } from "@aztec-labs/stdlib/block"
import type { AztecNode } from "@aztec-labs/stdlib/interfaces/client"
import type { PublicLogsQuery } from "@aztec-labs/stdlib/logs"
import { labelledTokenArtifact } from "@pp/bridge-core/artifacts"
import { publicEventsPage } from "@pp/bridge-core/public-events"
import {
	type AspSnapshot,
	assertRecordRoot,
	assertSizes,
	MAX_LEAVES,
	type RootRecord,
	SnapshotError,
	verifySnapshot,
} from "@pp/label-paths"

/**
 * The leaves in both lists of `s`, once `s` is verified as the snapshot of `record`: its sequence, both
 * roots from its leaves and both lengths. An overlap is reported, never refused: the pool's ASP can copy
 * public birth leaves into its own list at will.
 * @throws SnapshotError when `s` is not `record`'s snapshot
 */
export function listOverlap(record: RootRecord, s: AspSnapshot): bigint[] {
	if (s.sequence !== record.sequence) throw new SnapshotError("OutOfRange", "sequence")
	verifySnapshot(s)
	if (s.poolRoot !== record.poolRoot) throw new SnapshotError("RootMismatch", "poolRoot")
	if (s.birthRoot !== record.birthRoot) throw new SnapshotError("RootMismatch", "birthRoot")
	assertRecordRoot(record)
	assertSizes(record, s)
	const pool = new Set(s.poolLeaves)
	return s.birthLeaves.filter((leaf) => pool.has(leaf))
}

export type ShieldCount = { kind: "counted"; count: bigint } | { kind: "indeterminate"; reason: string }

/** The reads `countShields` makes. */
export type ShieldLogIo = {
	/** Whether the node serves block `n`. */
	hasBlock(n: number): Promise<boolean>
	/** The token's `ShieldDebited` logs from block 1 through `through`, one page after `after`; `next` is absent only on an empty page. */
	page(through: number, after: EventCursor | undefined): Promise<{ count: number; next: EventCursor | undefined }>
}

const firstLine = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0]?.slice(0, 200) ?? ""

/**
 * The token's successful shields from Aztec block 1 through block `through`, following the cursor until a
 * page comes back empty. A node that does not serve block 1, or fails a read, makes the count indeterminate: a partial count
 * would read as a bound it is not.
 */
export async function countShields(io: ShieldLogIo, through: number): Promise<ShieldCount> {
	try {
		if (!(await io.hasBlock(1))) return { kind: "indeterminate", reason: "the node serves no block 1" }
		let count = 0n
		let after: EventCursor | undefined
		do {
			const page = await io.page(through, after)
			count += BigInt(page.count)
			after = page.next
		} while (after !== undefined)
		return { kind: "counted", count }
	} catch (e) {
		return { kind: "indeterminate", reason: firstLine(e) }
	}
}

export type BirthBound = "within" | "over" | "indeterminate"

/**
 * An alarm, not a detector: a record that declares more births than shields ever landed has a birth list
 * the bot did not build from shields. A poster that shields one base unit per label it adds passes, and so
 * does a list collapsed into inner nodes, whose root keeps a smaller declared size.
 */
export const birthBound = (record: RootRecord, shields: ShieldCount): BirthBound =>
	shields.kind === "indeterminate" ? "indeterminate" : record.birthSize > shields.count ? "over" : "within"

/** Births the list can still take; at zero the bot can build no next birth list and posts nothing. */
export const birthHeadroom = (record: RootRecord): bigint => BigInt(MAX_LEAVES) - record.birthSize

let shieldDebited: Promise<EventMetadataDefinition> | undefined

/** `ShieldDebited(Field,(Field),u128)`, the public log of every shield that landed. */
function shieldDebitedEvent(): Promise<EventMetadataDefinition> {
	shieldDebited ??= (async () => {
		const abiType = labelledTokenArtifact.outputs.structs.events?.find(
			(e) => (e as { path?: string }).path === "LabelledToken::ShieldDebited",
		)
		if (!abiType) throw new Error("the token artifact declares no ShieldDebited event")
		const eventSelector = await EventSelector.fromSignature("ShieldDebited(Field,(Field),u128)")
		return { eventSelector, abiType: abiType as AbiType, fieldNames: ["birth_id", "owner", "amount"] }
	})().catch((err: unknown) => {
		// A failure may not recur (a hashing backend that failed to start), so it is not kept.
		shieldDebited = undefined
		throw err
	})
	return shieldDebited
}

/**
 * The live reads of `token`'s logs through `node`, each page pinned to block `at`, the record's: a page
 * the node can no longer serve from that fork throws, so a reorg reads as indeterminate, never as
 * another history's count.
 */
export function liveShieldLogs(
	node: Pick<AztecNode, "getBlockData" | "getPublicLogsByTags">,
	token: string,
	at: { number: number; hash: string },
): ShieldLogIo {
	const contractAddress = AztecAddress.fromStringUnsafe(token)
	const referenceBlock = { number: BlockNumber(at.number), hash: BlockHash.fromString(at.hash) }
	// The page reader takes no anchor, so the node it reads through adds one to every page's query.
	const anchored = { getPublicLogsByTags: (q: PublicLogsQuery) => node.getPublicLogsByTags({ ...q, referenceBlock }) }
	return {
		hasBlock: async (n) => (await node.getBlockData(BlockNumber(n))) !== undefined,
		async page(through, after) {
			const filter = { contractAddress, fromBlock: BlockNumber(1), toBlock: BlockNumber(through + 1), afterEvent: after }
			const { events, next } = await publicEventsPage(anchored, await shieldDebitedEvent(), filter)
			return { count: events.length, next }
		},
	}
}

/** Whether the node still serves block `at.hash` at height `at.number`; false once a reorg replaced it or the node dropped it. */
export async function stillCanonical(node: Pick<AztecNode, "getBlockData">, at: { number: number; hash: string }): Promise<boolean> {
	const data = await node.getBlockData(BlockNumber(at.number))
	return data !== undefined && data.blockHash.toString().toLowerCase() === at.hash.toLowerCase()
}

export type Watch = { overlap: bigint[]; shields: ShieldCount; birthBound: BirthBound; headroom: bigint }

/** Both checks and the headroom for `record`, read at block `block`, and the bot's snapshot of it. */
export async function watchLists(io: ShieldLogIo, record: RootRecord, block: number, s: AspSnapshot): Promise<Watch> {
	const overlap = listOverlap(record, s)
	const shields = await countShields(io, block)
	return { overlap, shields, birthBound: birthBound(record, shields), headroom: birthHeadroom(record) }
}

/** `w` as one report line's fields; the overlapping leaves are public, both lists being published. */
export const watchFields = (record: RootRecord, w: Watch): Record<string, string | bigint> => ({
	sequence: record.sequence,
	overlap: w.overlap.map((l) => `0x${l.toString(16)}`).join(","),
	birthSize: record.birthSize,
	shields: w.shields.kind === "counted" ? w.shields.count : `indeterminate: ${w.shields.reason}`,
	birthBound: w.birthBound,
	birthHeadroom: w.headroom,
})

/**
 * Why `w`, read through block `block`, ends a check: more births declared than shields landed, or a
 * shield history the node did not serve whole, which bounds nothing. Undefined when the shields cover
 * the births.
 */
export function shieldShortfall(
	record: RootRecord,
	w: Watch,
	block: number,
): { kind: "over" | "indeterminate"; message: string } | undefined {
	if (w.shields.kind === "indeterminate")
		return { kind: "indeterminate", message: `no whole ShieldDebited history from block 1 through block ${block}: ${w.shields.reason}` }
	if (w.birthBound === "over") return { kind: "over", message: `${record.birthSize} births declared, ${w.shields.count} shields landed` }
	return undefined
}
