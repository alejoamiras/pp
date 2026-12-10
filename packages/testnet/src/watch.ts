/**
 * Stateless watches over the registry's two lists, for `verify-deployment --bot` and the canary. With one
 * root, either list admits any label, so a revoked pool label put into the birth list spends again: no
 * check here can see that, since the pool list it left is gone. Seeing it needs an archive of every pool
 * list.
 */
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import type { EventCursor } from "@aztec-labs/aztec.js/events"
import { BlockNumber } from "@aztec-labs/foundation/branded-types"
import type { EventMetadataDefinition } from "@aztec-labs/stdlib/abi"
import { BlockHash } from "@aztec-labs/stdlib/block"
import type { AztecNode } from "@aztec-labs/stdlib/interfaces/client"
import type { PublicLogsQuery } from "@aztec-labs/stdlib/logs"
import { eventMeta } from "@pp/asp-bot"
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
import { firstLine } from "./errors"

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

export type LogCount = { kind: "counted"; count: bigint } | { kind: "indeterminate"; reason: string }

/** The reads `countLogs` makes of one of the token's events. */
export type LogIo = {
	/** Whether the node serves block `n`. */
	hasBlock(n: number): Promise<boolean>
	/** The event's logs from block 1 through `through`, one page after `after`; `next` is absent only on an empty page. */
	page(through: number, after: EventCursor | undefined): Promise<{ count: number; next: EventCursor | undefined }>
}

/** The two events that each make one birth: a shield's `ShieldDebited` and a request payment's `RequestPaid`. */
export const BIRTH_EVENTS = { shields: "ShieldDebited", payments: "RequestPaid" } as const
export type BirthLogIo = Record<keyof typeof BIRTH_EVENTS, LogIo>

/**
 * The event's logs from Aztec block 1 through block `through`, following the cursor until a page comes
 * back empty. A node that does not serve block 1, or fails a read, makes the count indeterminate: a partial
 * count would read as a bound it is not.
 */
export async function countLogs(io: LogIo, through: number): Promise<LogCount> {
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
 * An alarm, not a detector: a record that declares more births than shields and request payments ever
 * landed has a birth list the bot did not build from them. A poster that shields or pays one base unit per
 * label it adds passes, and so does a list collapsed into inner nodes, whose root keeps a smaller declared size.
 */
export function birthBound(record: RootRecord, shields: LogCount, payments: LogCount): BirthBound {
	if (shields.kind === "indeterminate" || payments.kind === "indeterminate") return "indeterminate"
	return record.birthSize > shields.count + payments.count ? "over" : "within"
}

/** Births the list can still take; at zero the bot can build no next birth list and posts nothing. */
export const birthHeadroom = (record: RootRecord): bigint => BigInt(MAX_LEAVES) - record.birthSize

const definitions = new Map<string, Promise<EventMetadataDefinition>>()

/** The token's event `name`, from its artifact's ABI, computed once per process. */
function tokenEvent(name: string): Promise<EventMetadataDefinition> {
	let def = definitions.get(name)
	if (!def) {
		def = eventMeta(labelledTokenArtifact, name).catch((err: unknown) => {
			// A failure may not recur (a hashing backend that failed to start), so it is not kept.
			definitions.delete(name)
			throw err
		})
		definitions.set(name, def)
	}
	return def
}

/**
 * The live reads of `token`'s birth logs through `node`, each page pinned to block `at`, the record's: a page
 * the node can no longer serve from that fork throws, so a reorg reads as indeterminate, never as
 * another history's count.
 */
export function liveBirthLogs(
	node: Pick<AztecNode, "getBlockData" | "getPublicLogsByTags">,
	token: string,
	at: { number: number; hash: string },
): BirthLogIo {
	const contractAddress = AztecAddress.fromStringUnsafe(token)
	const referenceBlock = { number: BlockNumber(at.number), hash: BlockHash.fromString(at.hash) }
	// The page reader takes no anchor, so the node it reads through adds one to every page's query.
	const anchored = { getPublicLogsByTags: (q: PublicLogsQuery) => node.getPublicLogsByTags({ ...q, referenceBlock }) }
	const reader = (name: string): LogIo => ({
		hasBlock: async (n) => (await node.getBlockData(BlockNumber(n))) !== undefined,
		async page(through, after) {
			const filter = { contractAddress, fromBlock: BlockNumber(1), toBlock: BlockNumber(through + 1), afterEvent: after }
			const { events, next } = await publicEventsPage(anchored, await tokenEvent(name), filter)
			return { count: events.length, next }
		},
	})
	return { shields: reader(BIRTH_EVENTS.shields), payments: reader(BIRTH_EVENTS.payments) }
}

/** Whether the node still serves block `at.hash` at height `at.number`; false once a reorg replaced it or the node dropped it. */
export async function stillCanonical(node: Pick<AztecNode, "getBlockData">, at: { number: number; hash: string }): Promise<boolean> {
	const data = await node.getBlockData(BlockNumber(at.number))
	return data !== undefined && data.blockHash.toString().toLowerCase() === at.hash.toLowerCase()
}

export type Watch = { overlap: bigint[]; shields: LogCount; payments: LogCount; birthBound: BirthBound; headroom: bigint }

/** Both checks and the headroom for `record`, read at block `block`, and the bot's snapshot of it. */
export async function watchLists(io: BirthLogIo, record: RootRecord, block: number, s: AspSnapshot): Promise<Watch> {
	const overlap = listOverlap(record, s)
	const [shields, payments] = await Promise.all([countLogs(io.shields, block), countLogs(io.payments, block)])
	return { overlap, shields, payments, birthBound: birthBound(record, shields, payments), headroom: birthHeadroom(record) }
}

const counted = (c: LogCount) => (c.kind === "counted" ? c.count : `indeterminate: ${c.reason}`)

/** `w` as one report line's fields; the overlapping leaves are public, both lists being published. */
export const watchFields = (record: RootRecord, w: Watch): Record<string, string | bigint> => ({
	sequence: record.sequence,
	overlap: w.overlap.map((l) => `0x${l.toString(16)}`).join(","),
	birthSize: record.birthSize,
	shields: counted(w.shields),
	payments: counted(w.payments),
	birthBound: w.birthBound,
	birthHeadroom: w.headroom,
})

/**
 * Why `w`, read through block `block`, ends a check: more births declared than shields and request
 * payments landed, or a history of either the node did not serve whole, which bounds nothing. Undefined
 * when the two cover the births.
 */
export function birthShortfall(
	record: RootRecord,
	w: Watch,
	block: number,
): { kind: "over" | "indeterminate"; message: string } | undefined {
	for (const k of ["shields", "payments"] as const) {
		const c = w[k]
		if (c.kind === "indeterminate")
			return {
				kind: "indeterminate",
				message: `no whole ${BIRTH_EVENTS[k]} history from block 1 through block ${block}: ${c.reason}`,
			}
	}
	if (w.birthBound === "over" && w.shields.kind === "counted" && w.payments.kind === "counted") {
		const message = `${record.birthSize} births declared, ${w.shields.count} shields and ${w.payments.count} request payments landed`
		return { kind: "over", message }
	}
	return undefined
}
