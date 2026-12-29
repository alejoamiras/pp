/**
 * Payment status for the Requests list. Each poll reads the token's `RequestPaid` logs from the window that
 * holds its owner's earliest listed opening, every page anchored at the proposed tip. Per owner, memory keeps
 * only how far the scans got through finalized blocks and the watched payments found there: a poll goes on
 * from that point, and the blocks past the finalized tip are read again every time, so a payment in a block
 * the chain drops turns back to waiting.
 */
import { AztecAddress as SdkAddress } from "@aztec-labs/aztec.js/addresses"
import { getPublicEvents } from "@aztec-labs/aztec.js/events"
import { BlockNumber } from "@aztec-labs/aztec.js/fields"
import type { AztecNode } from "@aztec-labs/aztec.js/node"
import { BridgeFailure, StatusLimitReached } from "../errors"
import { parseField } from "../parse"
import type { RequestStatus, Timer } from "../ports"
import type { AztecAddress } from "../stack-types"

/** Blocks per window: a poll names a window of this many blocks to the node, never a request's own block. */
export const STATUS_WINDOW = 1024
/** Past this many pages a poll stops: a node that never ends its answer cannot hold the read. */
export const MAX_PAID_PAGES = 500
/** The longest a scan waits for one node read, tighter than any transport deadline so a stalled read releases the send lock sooner; the read is abandoned, not aborted. */
export const READ_DEADLINE_MS = 30_000
/** The longest the history check after a payment's failure before its handoff may run, the send lock held throughout; past it the failure shows as it came. */
export const HISTORY_BUDGET_MS = 60_000
/** The node's most logs per tag and page (`MAX_LOGS_PER_TAG`); a page holding more is refused. */
const PAGE = 20

export type StatusNode = Pick<AztecNode, "getChainTips" | "getPublicLogsByTags">
export type PaidEvent = Parameters<typeof getPublicEvents>[1]
/** The page's node and the clock its reads are timed by. */
export type StatusChain = { node: StatusNode; timer: Timer }
type LogsQuery = Parameters<AztecNode["getPublicLogsByTags"]>[0]
type Tips = { proposed: number; hash: string; finalized: number }
/** Where a listed request opened, as its wallet reported it, and the finalized tip read just before that answer. */
export type Opening = { block: number; finalized: number }
/** Commitment → its opening, `null` when the wallet's block or the tip read before it was unusable. */
export type Openings = ReadonlyMap<bigint, Opening | null>
/** Each paid row's logged amount and whether its block is final, every row the poll could call waiting, and whether it read to the tip. */
type Read = { paid: ReadonlyMap<bigint, { amount: bigint; final: boolean }>; covered: ReadonlySet<bigint>; complete: boolean }

const unknown = () => new BridgeFailure("RPC_INCONSISTENT")
const safe = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n)
const HASH = /^0x[0-9a-fA-F]{64}$/

/**
 * `read()`'s answer, or RPC_INCONSISTENT once `READ_DEADLINE_MS` pass, or sooner at timer time `until`;
 * past `until` the read is not started.
 */
function withinDeadline<T>(timer: Timer, until: number, read: () => Promise<T>): Promise<T> {
	const ms = Math.min(READ_DEADLINE_MS, until - timer.now())
	if (!(ms > 0)) return Promise.reject(unknown())
	const stop = new AbortController()
	// Both sides settle this promise and nothing else: a promise left pending for good would keep every
	// read it was raced with alive.
	return new Promise<T>((resolve, reject) => {
		timer.sleep(ms, stop.signal).then((elapsed) => elapsed && reject(unknown()), reject)
		Promise.resolve()
			.then(read)
			.then(resolve, reject)
			.finally(() => stop.abort())
	})
}

/** @throws RPC_INCONSISTENT unless both tips are integers with `0 <= finalized <= proposed` and the proposed tip names its hash */
async function chainTips(c: StatusChain, until = Number.POSITIVE_INFINITY): Promise<Tips> {
	const tips = (await withinDeadline(c.timer, until, () => c.node.getChainTips())) as
		| Partial<Awaited<ReturnType<AztecNode["getChainTips"]>>>
		| undefined
	const proposed = tips?.proposed?.number
	const hash = tips?.proposed?.hash
	const finalized = tips?.finalized?.block?.number
	if (!safe(proposed) || !safe(proposed + 1) || !safe(finalized) || finalized < 0 || finalized > proposed) throw unknown()
	if (typeof hash !== "string" || !HASH.test(hash)) throw unknown()
	return { proposed, hash, finalized }
}

/** The finalized tip, read before a listing so that each opening it lists carries it; `null` when unreadable. */
export async function finalizedNow(c: StatusChain): Promise<number | null> {
	try {
		return (await chainTips(c)).finalized
	} catch {
		return null
	}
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
 * The node as `getPublicEvents` sees it: every page anchored at the proposed tip, timed, and asked
 * after the position `moveTo` set, with the raw page kept. aztec.js only gives a cursor after a page
 * of exactly `PAGE` logs, so a node with a lower cap would end every scan at its first page; the
 * cursor here comes from the raw logs, and only an empty page ends a scan.
 */
function pagesFrom(c: StatusChain, tips: Tips, until: number) {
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
			const answer = await withinDeadline(c.timer, until, () => c.node.getPublicLogsByTags({ ...q, tags, referenceBlock, toBlock }))
			// One tag asked, one list of logs answered: aztec.js would read only the first of several.
			if (!Array.isArray(answer) || answer.length !== 1 || !Array.isArray(answer[0])) throw unknown()
			raw = answer[0]
			return answer
		},
	} as unknown as AztecNode
	return { anchored, raw: () => raw, moveTo: (p: Position) => (after = p) }
}

type PaidFields = { commitment?: unknown; amount?: unknown }

/**
 * A page's payments, each commitment with its amount as decoded, and its last log's position, every
 * log checked in order after `prev`; `null` for an empty page.
 */
function pageOf(
	logs: unknown[],
	events: { event?: PaidFields }[],
	prev: Position | null,
	from: number,
	tips: Tips,
): { payments: { commitment: bigint; amount: unknown; at: Position }[]; last: Position } | null {
	if (logs.length !== events.length || logs.length > PAGE) throw unknown()
	if (logs.length === 0) return null
	let last = prev
	const payments = logs.map((log, i) => {
		const at = positionOf(log, last, from, tips)
		last = at
		const commitment = parseField(events[i]?.event?.commitment)
		if (commitment === null) throw unknown()
		return { commitment, amount: events[i]?.event?.amount, at }
	})
	return { payments, last: last as unknown as Position }
}

/** A payment's amount as `pay_request` takes it: a u128 above zero. */
function paidAmount(amount: unknown): bigint {
	if (typeof amount !== "bigint" || amount <= 0n || amount >= 1n << 128n) throw unknown()
	return amount
}

/** A watched payment as its log names it. */
type Payment = { amount: bigint; block: number }

/**
 * Where a scan stands in finalized blocks: the block it reads from, the last log it read at or below the finalized
 * tip, and the watched payments among those logs.
 */
type Checkpoint = { from: number; at: Position | null; found: ReadonlyMap<bigint, Payment> }

const startAt = (from: number): Checkpoint => ({ from, at: null, found: new Map() })

/**
 * `reached` moved over `payments`' logs at or below block `finalized`, with the watched payments among them; `seen`
 * takes every watched payment, final or not.
 */
function foldPage(
	payments: readonly { commitment: bigint; amount: unknown; at: Position }[],
	want: ReadonlySet<bigint>,
	finalized: number,
	reached: Checkpoint,
	seen: Map<bigint, Payment>,
): Checkpoint {
	const found = new Map(reached.found)
	let at = reached.at
	for (const p of payments) {
		const payment = want.has(p.commitment) ? { amount: paidAmount(p.amount), block: p.at[0] } : null
		if (payment) seen.set(p.commitment, payment)
		// Logs come in chain order, so those at or below the finalized tip lead the page.
		if (p.at[0] > finalized) continue
		at = p.at
		if (payment) found.set(p.commitment, payment)
	}
	return { from: reached.from, at, found }
}

/**
 * Which of `want` the token logged a payment of after `start`, up to the proposed tip, each with the amount and
 * block it logged, and where the scan stood in finalized blocks when it ended; it stops early once every one is
 * seen, and otherwise only at an empty page (`complete`) or after `MAX_PAID_PAGES` page reads.
 * @throws StatusLimitReached at the page limit when the scan moved nothing past `start`; RPC_INCONSISTENT for a
 *   late read, a read past timer time `until`, a page that is malformed, oversized or holds a log out of order,
 *   outside the range or without a commitment, or a payment of one of `want` whose amount is not a u128 above zero
 */
async function paidSince(
	c: StatusChain,
	meta: PaidEvent,
	token: AztecAddress,
	start: Checkpoint,
	tips: Tips,
	want: ReadonlySet<bigint>,
	until = Number.POSITIVE_INFINITY,
): Promise<{ seen: Map<bigint, Payment>; reached: Checkpoint; complete: boolean }> {
	const seen = new Map(start.found)
	if (seen.size === want.size) return { seen, reached: start, complete: true }
	const pages = pagesFrom(c, tips, until)
	if (start.at) pages.moveTo(start.at)
	const filter = { contractAddress: SdkAddress.fromStringUnsafe(token), fromBlock: BlockNumber(start.from) }
	let reached = start
	let last = start.at
	for (let read = 0; read < MAX_PAID_PAGES; read++) {
		const { events } = await getPublicEvents<PaidFields>(pages.anchored, meta, filter)
		const page = pageOf(pages.raw(), events, last, start.from, tips)
		if (page === null) return { seen, reached, complete: true }
		last = page.last
		reached = foldPage(page.payments, want, tips.finalized, reached, seen)
		if (seen.size === want.size) return { seen, reached, complete: true }
		pages.moveTo(last)
	}
	if (reached.at === start.at) throw new StatusLimitReached()
	return { seen, reached, complete: false }
}

/**
 * Whether the token logged a payment of `commitment` since its first block, within `MAX_PAID_PAGES`
 * pages and `HISTORY_BUDGET_MS`. Any failure, either limit and a late read included, reads `false`:
 * the answer only ever names a refusal.
 */
export async function paidInHistory(
	c: StatusChain,
	paidEvent: () => Promise<PaidEvent>,
	token: AztecAddress,
	commitment: bigint,
): Promise<boolean> {
	const until = c.timer.now() + HISTORY_BUDGET_MS
	try {
		const meta = await paidEvent()
		const tips = await chainTips(c, until)
		return (await paidSince(c, meta, token, startAt(1), tips, new Set([commitment]), until)).seen.has(commitment)
	} catch {
		return false
	}
}

const sameRows = (a: ReadonlySet<bigint>, b: ReadonlySet<bigint>) => a.size === b.size && [...a].every((x) => b.has(x))

/** An owner's checkpoint, for the rows it watched. */
type Kept = Checkpoint & { rows: ReadonlySet<bigint> }

/**
 * One poll of `rows`, from `kept` when it watched the same rows from the same or an earlier start and its last log lies
 * between this poll's start and finalized tip, else from the start. A row's opening counts only when it is at or below the proposed tip. The read starts no later than one past
 * the finalized tip, as read now and as kept from the listings: an opening not final when listed may have moved to
 * an earlier block since.
 */
async function pollRows(
	c: StatusChain,
	meta: PaidEvent,
	token: AztecAddress,
	rows: Openings,
	kept: Kept | null,
): Promise<{ read: Read; kept: Kept | null }> {
	const tips = await chainTips(c)
	const starts = new Map<bigint, number>()
	for (const [commitment, o] of rows)
		if (o !== null && safe(o.block) && o.block >= 1 && o.block <= tips.proposed && safe(o.finalized))
			starts.set(commitment, Math.min(o.block, o.finalized + 1, tips.finalized + 1))
	if (starts.size === 0) return { read: { paid: new Map(), covered: new Set(), complete: true }, kept: null }
	const earliest = Math.min(...starts.values())
	const bound = Math.max(1, Math.floor(earliest / STATUS_WINDOW) * STATUS_WINDOW)
	const covered = new Set(starts.keys())
	// Reused only from a last log between this poll's start and its finalized tip: one below the start would ask the
	// node for logs before it, and one past the tip (a node behind the last one) is not final here.
	const at = kept?.at
	const reusable = kept && at && sameRows(kept.rows, covered) && kept.from <= bound && at[0] >= bound && at[0] <= tips.finalized
	const start = reusable ? { ...kept, from: bound } : startAt(bound)
	const { seen, reached, complete } = await paidSince(c, meta, token, start, tips, covered)
	const paid = new Map([...seen].map(([commitment, p]) => [commitment, { amount: p.amount, final: p.block <= tips.finalized }]))
	return { read: { paid, covered, complete }, kept: { ...reached, rows: covered } }
}

export interface RequestStatusDeps extends StatusChain {
	paidEvent: () => Promise<PaidEvent>
	token: AztecAddress
	/** The poll interval: an owner's next poll starts no sooner than this after the last one ended. */
	gapMs: number
}

export interface RequestStatuses {
	/**
	 * Starts a listing of `owner`'s rows; call it before the listing's first read. The function it returns
	 * replaces `owner`'s rows with the listing's, unless a listing of `owner` that started after it already
	 * has, since listings can finish out of order. Either way the tips it read join the lowest kept per
	 * request and block, which a shown row takes for its own block.
	 */
	listing(owner: AztecAddress): (rows: Openings) => void
	/**
	 * The listed request's status from its owner's next poll, or the running one if that poll holds the
	 * row: paid with the amount its payment logged, final once that payment's block is at or below the
	 * finalized tip the poll read; "waiting" only when the poll read to the tip from a bound at or below
	 * the row's opening; "checking" when the poll stopped at its page limit after reading further than the
	 * last one, which the next poll goes on from.
	 * @throws StatusLimitReached when the poll stopped at its page limit without reading further, for every
	 *   row it held; RPC_INCONSISTENT for a row no recorded listing holds, an unusable opening or an unusable
	 *   or late answer
	 */
	status(commitment: bigint): Promise<RequestStatus>
	/**
	 * Drops every listing, tip and checkpoint kept, for every owner. A listing or poll under way answers its caller and
	 * keeps nothing; a status asked for after this needs a listing again.
	 */
	forget(): void
}

/** Commitment, then the block a listing put its opening at, to the lowest finalized tip kept for it. */
type KeptTips = Map<bigint, Map<number, number>>

/**
 * `o` under its block's lowest tip in `kept`, once `o`'s own tip is taken into it. A wallet still on a
 * fork the page's node left would otherwise lift the start past where the opening moved.
 */
function lowestAt(kept: KeptTips, commitment: bigint, o: Opening): Opening {
	const blocks = kept.get(commitment) ?? new Map<number, number>()
	kept.set(commitment, blocks)
	const finalized = Math.min(blocks.get(o.block) ?? o.finalized, o.finalized)
	blocks.set(o.block, finalized)
	return { block: o.block, finalized }
}

/** A superseded listing's tips: taken into `kept`, and lowering a shown row at the same block. */
function foldTips(kept: KeptTips, shown: Map<bigint, Opening | null> | undefined, rows: Openings): void {
	for (const [commitment, o] of rows) {
		if (o === null) continue
		const lowered = lowestAt(kept, commitment, o)
		if (shown?.get(commitment)?.block === o.block) shown.set(commitment, lowered)
	}
}

type Cadence = { running: { rows: ReadonlySet<bigint>; done: Promise<Read> } | null; queued: Promise<Read> | null; endedAt: number | null }

/** Statuses for the page's accounts: per owner, one poll at a time, spaced by `gapMs` from the last one's end. */
export function requestStatuses(d: RequestStatusDeps): RequestStatuses {
	const openings = new Map<AztecAddress, Map<bigint, Opening | null>>()
	/**
	 * Per owner, request and block, the lowest finalized tip any listing reported with it this session,
	 * recorded or superseded, reset only by `forget`. A recorded listing shows each row at its own block under that
	 * block's minimum; a superseded listing lowers a shown row only at the same block and adds no row.
	 */
	const lowest = new Map<AztecAddress, KeptTips>()
	const ownerOf = new Map<bigint, AztecAddress>()
	/** Per owner, how far its last poll got through finalized blocks. */
	const checkpoints = new Map<AztecAddress, Kept>()
	const cadences = new Map<AztecAddress, Cadence>()
	/** Per owner, how many listings have started and the number of the last one whose rows were recorded. */
	const listings = new Map<AztecAddress, { started: number; recorded: number }>()
	/**
	 * Aborted by `forget`, which starts the next one: a listing or a poll begun under an earlier one writes nothing back,
	 * and a poll queued under one never starts.
	 */
	let era = new AbortController()

	const start = (owner: AztecAddress, c: Cadence): Promise<Read> => {
		const rows = openings.get(owner) ?? new Map<bigint, Opening | null>()
		const { signal } = era
		const done = d
			.paidEvent()
			.then((meta) => pollRows(d, meta, d.token, rows, checkpoints.get(owner) ?? null))
			.then(({ read, kept }) => {
				if (signal.aborted) return read
				if (kept) checkpoints.set(owner, kept)
				else checkpoints.delete(owner)
				return read
			})
			.finally(() => {
				c.running = null
				c.endedAt = d.timer.now()
			})
		c.running = { rows: new Set(rows.keys()), done }
		return done
	}
	const enqueue = (owner: AztecAddress, c: Cadence): Promise<Read> => {
		const { signal } = era
		const ended = c.running ? c.running.done.then(noop, noop) : Promise.resolve()
		const queued: Promise<Read> = ended
			.then(() => {
				if (signal.aborted) throw unknown()
				const wait = c.endedAt === null ? 0 : c.endedAt + d.gapMs - d.timer.now()
				return wait > 0 ? d.timer.sleep(wait) : true
			})
			// Cleared in the same step that starts the poll, so no caller can queue a second one between the
			// two, and cleared on a failed wait too, which would otherwise hold the owner's polls for good.
			.then(
				() => {
					if (c.queued === queued) c.queued = null
					if (signal.aborted) throw unknown()
					return start(owner, c)
				},
				(err: unknown) => {
					if (c.queued === queued) c.queued = null
					throw err
				},
			)
		c.queued = queued
		return queued
	}
	const cadenceOf = (owner: AztecAddress): Cadence => {
		const c = cadences.get(owner) ?? { running: null, queued: null, endedAt: null }
		cadences.set(owner, c)
		return c
	}

	/** The rows of `owner`'s `n`-th listing, as `listing` describes. */
	const record = (owner: AztecAddress, l: { started: number; recorded: number }, n: number, rows: Openings) => {
		const kept: KeptTips = lowest.get(owner) ?? new Map()
		lowest.set(owner, kept)
		if (n <= l.recorded) {
			foldTips(kept, openings.get(owner), rows)
			return
		}
		l.recorded = n
		for (const [commitment, holder] of ownerOf) if (holder === owner && !rows.has(commitment)) ownerOf.delete(commitment)
		for (const commitment of rows.keys()) ownerOf.set(commitment, owner)
		openings.set(owner, new Map([...rows].map(([commitment, o]) => [commitment, o === null ? null : lowestAt(kept, commitment, o)])))
	}

	return {
		listing(owner) {
			const l = listings.get(owner) ?? { started: 0, recorded: 0 }
			listings.set(owner, l)
			const n = ++l.started
			const { signal } = era
			return (rows) => {
				if (!signal.aborted) record(owner, l, n, rows)
			}
		},
		async status(commitment) {
			const owner = ownerOf.get(commitment)
			if (owner === undefined) throw unknown()
			const c = cadenceOf(owner)
			const read = await (c.running?.rows.has(commitment) ? c.running.done : (c.queued ?? enqueue(owner, c)))
			const paid = read.paid.get(commitment)
			if (paid !== undefined) return { status: "paid", ...paid }
			if (!read.covered.has(commitment)) throw unknown()
			return read.complete ? { status: "waiting" } : { status: "checking" }
		},
		forget() {
			era.abort()
			era = new AbortController()
			for (const m of [openings, lowest, ownerOf, checkpoints, cadences, listings]) m.clear()
		},
	}
}

function noop(): void {}
