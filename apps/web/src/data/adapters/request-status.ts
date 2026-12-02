/**
 * Payment status for the Requests list. Each poll reads the token's `RequestPaid` logs again from the
 * window that holds its owner's earliest listed opening, every page anchored at the proposed tip.
 * Nothing is kept from one poll to the next, so a poll that was wrong (a fork, a lagging node, a row
 * listed late, another account) is corrected by the next one.
 */
import { AztecAddress as SdkAddress } from "@aztec-labs/aztec.js/addresses"
import { getPublicEvents } from "@aztec-labs/aztec.js/events"
import { BlockNumber } from "@aztec-labs/aztec.js/fields"
import type { AztecNode } from "@aztec-labs/aztec.js/node"
import { BridgeFailure, StatusLimitReached } from "../errors"
import { parseField } from "../parse"
import type { Timer } from "../ports"
import type { AztecAddress } from "../stack-types"

/** Blocks per window: a poll names a window of this many blocks to the node, never a request's own block. */
export const STATUS_WINDOW = 1024
/** Past this many pages a poll stops: a node that never ends its answer cannot hold the read. */
export const MAX_PAID_PAGES = 500
/** The node's most logs per tag and page (`MAX_LOGS_PER_TAG`); a page holding more is refused. */
const PAGE = 20

export type StatusNode = Pick<AztecNode, "getChainTips" | "getPublicLogsByTags">
export type PaidEvent = Parameters<typeof getPublicEvents>[1]
type LogsQuery = Parameters<AztecNode["getPublicLogsByTags"]>[0]
type Tips = { proposed: number; hash: string; finalized: number }
/** Commitment → the block its opening landed in as the wallet reported it, `null` when that was unusable. */
export type Openings = ReadonlyMap<bigint, number | null>
type Read = { paid: ReadonlySet<bigint>; covered: ReadonlySet<bigint> }

const unknown = () => new BridgeFailure("RPC_INCONSISTENT")
const safe = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n)

/** @throws RPC_INCONSISTENT unless both tips are integers with `0 <= finalized <= proposed` */
async function chainTips(node: StatusNode): Promise<Tips> {
	const tips = (await node.getChainTips()) as Partial<Awaited<ReturnType<AztecNode["getChainTips"]>>> | undefined
	const proposed = tips?.proposed?.number
	const hash = tips?.proposed?.hash
	const finalized = tips?.finalized?.block?.number
	if (!safe(proposed) || !safe(finalized) || finalized < 0 || finalized > proposed || typeof hash !== "string") throw unknown()
	return { proposed, hash, finalized }
}

/** A log's place in the chain: block, transaction within it, log within that. */
type Position = readonly [block: number, tx: number, log: number]

const later = (a: Position, b: Position): boolean => {
	if (a[0] !== b[0]) return a[0] > b[0]
	if (a[1] !== b[1]) return a[1] > b[1]
	return a[2] > b[2]
}

/** A raw log's position, which must lie in `[from, proposed]` and after `prev`. */
function positionOf(log: unknown, prev: Position | null, from: number, tips: Tips): Position {
	const { blockNumber: b, txIndexWithinBlock: t, logIndexWithinTx: l } = (log ?? {}) as Record<string, unknown>
	if (!safe(b) || !safe(t) || !safe(l) || t < 0 || l < 0 || b < from || b > tips.proposed) throw unknown()
	const at: Position = [b, t, l]
	if (prev !== null && !later(at, prev)) throw unknown()
	return at
}

/**
 * The node as `getPublicEvents` sees it: every page anchored at the proposed tip and asked after the
 * position `moveTo` set, with the raw page kept. aztec.js only gives a cursor after a page of exactly
 * `PAGE` logs, so a node with a lower cap would end every scan at its first page; the cursor here
 * comes from the raw logs, and only an empty page ends a scan.
 */
function pagesFrom(node: StatusNode, tips: Tips) {
	// The node client sends its parameters as JSON, where a block hash is its hex string and a log
	// cursor its three numbers.
	const referenceBlock = { number: BlockNumber(tips.proposed), hash: tips.hash } as unknown as LogsQuery["referenceBlock"]
	const toBlock = BlockNumber(tips.proposed + 1)
	let after: Position | null = null
	let raw: unknown[] = []
	const anchored = {
		getPublicLogsByTags: async (q: LogsQuery) => {
			const tag = q.tags[0]
			const afterLog = after && { blockNumber: after[0], txIndexWithinBlock: after[1], logIndexWithinTx: after[2] }
			const tags = afterLog ? ([{ tag, afterLog }] as unknown as LogsQuery["tags"]) : q.tags
			const answer = await node.getPublicLogsByTags({ ...q, tags, referenceBlock, toBlock })
			raw = Array.isArray(answer?.[0]) ? answer[0] : []
			return answer
		},
	} as unknown as AztecNode
	return { anchored, raw: () => raw, moveTo: (p: Position) => (after = p) }
}

/**
 * Which of `want` the token logged a payment of from block `from` up to the proposed tip; it stops
 * early once every one is seen, and otherwise only at an empty page.
 * @throws StatusLimitReached after `MAX_PAID_PAGES` page reads, the empty one included; RPC_INCONSISTENT
 *   for a page that is oversized or holds a log out of order or outside the range
 */
async function paidSince(node: StatusNode, meta: PaidEvent, token: AztecAddress, from: number, tips: Tips, want: ReadonlySet<bigint>) {
	const pages = pagesFrom(node, tips)
	const filter = { contractAddress: SdkAddress.fromStringUnsafe(token), fromBlock: BlockNumber(from) }
	const seen = new Set<bigint>()
	let last: Position | null = null
	for (let read = 0; read < MAX_PAID_PAGES; read++) {
		const { events } = await getPublicEvents<{ commitment?: unknown }>(pages.anchored, meta, filter)
		const logs = pages.raw()
		if (logs.length !== events.length || logs.length > PAGE) throw unknown()
		if (logs.length === 0) return seen
		for (const [i, log] of logs.entries()) {
			last = positionOf(log, last, from, tips)
			const commitment = parseField(events[i]?.event?.commitment)
			if (commitment !== null && want.has(commitment)) seen.add(commitment)
		}
		if (seen.size === want.size) return seen
		pages.moveTo(last as Position)
	}
	throw new StatusLimitReached()
}

/**
 * Whether the token logged a payment of `commitment` since its first block, within `MAX_PAID_PAGES`
 * pages. Any failure, the page limit included, reads `false`: the answer only ever names a refusal.
 */
export async function paidInHistory(
	node: StatusNode,
	paidEvent: () => Promise<PaidEvent>,
	token: AztecAddress,
	commitment: bigint,
): Promise<boolean> {
	try {
		const meta = await paidEvent()
		return (await paidSince(node, meta, token, 1, await chainTips(node), new Set([commitment]))).has(commitment)
	} catch {
		return false
	}
}

/**
 * One poll of `rows`. A row's opening counts only when it is at or below the proposed tip, and the
 * read starts no later than `finalized + 1`, where an opening that has not settled may still move.
 */
async function pollRows(node: StatusNode, meta: PaidEvent, token: AztecAddress, rows: Openings): Promise<Read> {
	const tips = await chainTips(node)
	const starts = new Map<bigint, number>()
	for (const [commitment, opening] of rows)
		if (safe(opening) && opening >= 1 && opening <= tips.proposed) starts.set(commitment, Math.min(opening, tips.finalized + 1))
	if (starts.size === 0) return { paid: new Set(), covered: new Set() }
	const earliest = Math.min(...starts.values())
	const bound = Math.max(1, Math.floor(earliest / STATUS_WINDOW) * STATUS_WINDOW)
	const covered = new Set(starts.keys())
	return { paid: await paidSince(node, meta, token, bound, tips, covered), covered }
}

export interface RequestStatusDeps {
	node: StatusNode
	paidEvent: () => Promise<PaidEvent>
	token: AztecAddress
	timer: Timer
	/** The poll interval: an owner's next poll starts no sooner than this after the last one ended. */
	gapMs: number
}

export interface RequestStatuses {
	/** Replaces `owner`'s rows with those of its wallet's latest listing. */
	listed(owner: AztecAddress, rows: Openings): void
	/**
	 * The listed request's status from its owner's next poll, or the running one if that poll holds the
	 * row. "waiting" only when the poll read to the tip from a bound at or below the row's opening.
	 * @throws StatusLimitReached when the poll stopped at its page limit, for every row it held;
	 *   RPC_INCONSISTENT for a row no listing holds, an unusable opening or an unusable answer
	 */
	status(commitment: bigint): Promise<"paid" | "waiting">
}

type Cadence = { running: { rows: ReadonlySet<bigint>; done: Promise<Read> } | null; queued: Promise<Read> | null; endedAt: number | null }

/** Statuses for the page's accounts: per owner, one poll at a time, spaced by `gapMs` from the last one's end. */
export function requestStatuses(d: RequestStatusDeps): RequestStatuses {
	const openings = new Map<AztecAddress, Openings>()
	const ownerOf = new Map<bigint, AztecAddress>()
	const cadences = new Map<AztecAddress, Cadence>()

	const start = (owner: AztecAddress, c: Cadence): Promise<Read> => {
		const rows = openings.get(owner) ?? new Map<bigint, number | null>()
		const done = d
			.paidEvent()
			.then((meta) => pollRows(d.node, meta, d.token, rows))
			.finally(() => {
				c.running = null
				c.endedAt = d.timer.now()
			})
		c.running = { rows: new Set(rows.keys()), done }
		return done
	}
	const enqueue = (owner: AztecAddress, c: Cadence): Promise<Read> => {
		const ended = c.running ? c.running.done.then(noop, noop) : Promise.resolve()
		const queued = ended
			.then(() => {
				const wait = c.endedAt === null ? 0 : c.endedAt + d.gapMs - d.timer.now()
				return wait > 0 ? d.timer.sleep(wait) : true
			})
			.then(() => {
				c.queued = null
				return start(owner, c)
			})
		c.queued = queued
		return queued
	}
	const cadenceOf = (owner: AztecAddress): Cadence => {
		const c = cadences.get(owner) ?? { running: null, queued: null, endedAt: null }
		cadences.set(owner, c)
		return c
	}

	return {
		listed(owner, rows) {
			for (const [commitment, holder] of ownerOf) if (holder === owner && !rows.has(commitment)) ownerOf.delete(commitment)
			for (const commitment of rows.keys()) ownerOf.set(commitment, owner)
			openings.set(owner, new Map(rows))
		},
		async status(commitment) {
			const owner = ownerOf.get(commitment)
			if (owner === undefined) throw unknown()
			const c = cadenceOf(owner)
			const read = await (c.running?.rows.has(commitment) ? c.running.done : (c.queued ?? enqueue(owner, c)))
			if (read.paid.has(commitment)) return "paid"
			if (read.covered.has(commitment)) return "waiting"
			throw unknown()
		},
	}
}

function noop(): void {}
