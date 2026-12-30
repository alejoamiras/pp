import type { Hash, Hex } from "viem"
import { BridgeClientError } from "./errors"
import type { ExitStatus, ExitTicket } from "./types"

/** One page of a cursor-paged query, and the cursor after its last item, which a page with items carries. */
export type Page<T, C> = { items: T[]; next?: C }

/**
 * Reads pages until one comes back empty, each asked after the cursor the one before gave, and keeps the items `keep`
 * passes, so what it holds grows with what it keeps, not with what it reads. Neither a short page nor one `keep`
 * empties is the end: how many items a page holds is the server's choice, and paging follows the page as read.
 * @throws Error when a page with items gives no cursor, which would read the first page again
 */
export async function allPages<T, C>(
	fetch: (after: C | undefined) => Promise<Page<T, C>>,
	keep: (item: T) => boolean = () => true,
): Promise<T[]> {
	const out: T[] = []
	let after: C | undefined
	for (;;) {
		const page = await fetch(after)
		if (page.items.length === 0) return out
		if (page.next === undefined) throw new Error("allPages: a page with items gave no cursor")
		// One by one: a spread passes each item as an argument, and engines cap a call's arguments.
		for (const item of page.items) if (keep(item)) out.push(item)
		after = page.next
	}
}

/**
 * Each ticket's index among its transaction's L2→L1 messages, the index a membership witness
 * needs, or `undefined` for a ticket with no matching message left. Tickets arrive in emission order;
 * the k-th ticket with a given message hash is the k-th occurrence of that hash, so identical exits in
 * one transaction stay distinct.
 */
export function messageIndices(ticketHashes: readonly Hex[], messagesInTx: readonly Hex[]): (number | undefined)[] {
	const used = new Set<number>()
	return ticketHashes.map((h) => {
		const i = messagesInTx.findIndex((m, j) => !used.has(j) && m.toLowerCase() === h.toLowerCase())
		if (i < 0) return undefined
		used.add(i)
		return i
	})
}

/** A ticket's Outbox leaf: the `(epoch, leafId)` its witness proves. */
export type ExitWitness = { epoch: bigint; leafId: bigint }

/** The L1 header one decision's reads are bound to. */
export type ExitPin = { number: bigint; hash: Hash }

export type ExitReads<W extends ExitWitness = ExitWitness> = {
	/** The endpoint's latest header, at or above `floor` (such as a receipt's block: a backend can lag the one that served it). */
	pin(floor?: bigint): Promise<ExitPin>
	/** @throws BridgeClientError `RPC_INCONSISTENT` unless `at` is still the header at its height. */
	holds(at: ExitPin): Promise<void>
	/**
	 * The witness a settle of unpaid `t` uses at `at`, once an Outbox root covers it: its own leaf, or one an
	 * identical exit left free once that exit's settle consumed `t`'s.
	 */
	witness(t: ExitTicket, at: ExitPin): Promise<W | undefined>
	/**
	 * The transaction of the portal's `ExitSettled` under the ticket's exit id up to `at`, if any; the portal
	 * emits one id at most once. Callers accept it only with {@link ExitReads.paid} true at the same `at`:
	 * the scan is by number, so the event may come from a backend on another branch.
	 * @throws BridgeClientError `RPC_INCONSISTENT` when that event's payee, amount or label is not the
	 * ticket's, or its block is not canonical
	 */
	settledTx(t: ExitTicket, at: ExitPin): Promise<Hash | null>
	/**
	 * Whether the portal had paid the ticket's exit id at `at`. The id is the ticket's own, whichever Outbox leaf
	 * paid it, so an identical exit paid at this ticket's leaf leaves it unpaid.
	 */
	paid(t: ExitTicket, at: ExitPin): Promise<boolean>
}

export type ExitState<W extends ExitWitness = ExitWitness> =
	| { status: "proving" }
	| { status: "ready"; witness: W }
	| { status: "settled"; tx: Hash }

/** `read` at one fresh header at or above `floor`, which must still be canonical once `read` returns. */
async function atOnePin<W extends ExitWitness, T>(
	io: ExitReads<W>,
	floor: bigint | undefined,
	read: (at: ExitPin) => Promise<T>,
): Promise<[T, ExitPin]> {
	const at = await io.pin(floor)
	const value = await read(at)
	await io.holds(at)
	return [value, at]
}

/**
 * The paid flag at `at`, and the settling transaction only when paid: the portal marks an exit id paid and
 * emits its `ExitSettled` in one call, so an unpaid id has no event on `at`'s branch.
 */
async function settledAtPin<W extends ExitWitness>(
	io: ExitReads<W>,
	t: ExitTicket,
	at: ExitPin,
): Promise<{ tx: Hash | null; paid: boolean }> {
	if (!(await io.paid(t, at))) return { tx: null, paid: false }
	return { tx: await io.settledTx(t, at), paid: true }
}

/** The transaction that settled `t`, read at a fresh header at or above `floor`. */
export async function settledAt<W extends ExitWitness>(io: ExitReads<W>, t: ExitTicket, floor?: bigint): Promise<Hash | null> {
	const [{ tx }] = await atOnePin(io, floor, (at) => settledAtPin(io, t, at))
	return tx
}

/**
 * Each ticket's paid flag and settling transaction at `at`.
 * @throws BridgeClientError `RPC_INCONSISTENT` unless `at` is still canonical once the reads end, or as `settledTx` does
 */
export async function settledAllAt<W extends ExitWitness>(
	io: ExitReads<W>,
	tickets: readonly ExitTicket[],
	at: ExitPin,
): Promise<{ tx: Hash | null; paid: boolean }[]> {
	const out: { tx: Hash | null; paid: boolean }[] = []
	for (const t of tickets) out.push(await settledAtPin(io, t, at))
	await io.holds(at)
	return out
}

type Decision<W extends ExitWitness> = ExitState<W> | { status: "paid" }

/**
 * Every read of one decision is bound to one header: the paid flag and the Outbox root at its hash, the event
 * scan up to it. A paid exit is settled whether or not its own leaf has a root yet, since an identical exit's
 * leaf may have paid it. `settled` needs the portal's event under the ticket's exit id; an id paid with no such
 * event at the same header (the mark and the event are one transaction) is re-read once at a later header and
 * then reported.
 * @throws BridgeClientError `RPC_INCONSISTENT` when the header moved during the reads, or as `settledTx` does
 */
export async function exitState<W extends ExitWitness>(io: ExitReads<W>, t: ExitTicket): Promise<ExitState<W>> {
	const [s, at] = await atOnePin(io, undefined, async (at): Promise<Decision<W>> => {
		const { tx, paid } = await settledAtPin(io, t, at)
		if (tx) return { status: "settled", tx }
		if (paid) return { status: "paid" }
		const witness = await io.witness(t, at)
		return witness ? { status: "ready", witness } : { status: "proving" }
	})
	if (s.status !== "paid") return s
	const reread = await settledAt(io, t, at.number)
	if (reread) return { status: "settled", tx: reread }
	throw new BridgeClientError("RPC_INCONSISTENT")
}

/**
 * The ticket's status at one fresh header, without the history scan that finding its settling transaction
 * takes: the portal marks an exit id paid only in the call that pays it, so the flag alone tells settled from
 * the rest.
 * @throws BridgeClientError `RPC_INCONSISTENT` when the header moved during the reads
 */
export async function exitStatus<W extends ExitWitness>(io: ExitReads<W>, t: ExitTicket): Promise<ExitStatus> {
	const [status] = await atOnePin(io, undefined, async (at): Promise<ExitStatus> => {
		if (await io.paid(t, at)) return "settled"
		return (await io.witness(t, at)) ? "ready" : "proving"
	})
	return status
}

/**
 * Settles a ready ticket, or returns the transaction that already did. If another payer settles
 * between the read and the send, the send fails before broadcasting and the event under the ticket's
 * exit id names that payer's transaction. A `send` that broadcast re-reads at its receipt's block itself, and its
 * error carries `l1TxHash`; that error is final here, since a re-read without the floor could land on
 * a backend below the receipt.
 */
export async function settleWith<W extends ExitWitness>(io: ExitReads<W>, t: ExitTicket, send: (w: W) => Promise<Hash>): Promise<Hash> {
	const s = await exitState(io, t)
	if (s.status === "settled") return s.tx
	if (s.status === "proving") throw new BridgeClientError("EXIT_NOT_READY")
	try {
		return await send(s.witness)
	} catch (e) {
		if (e instanceof BridgeClientError && e.l1TxHash) throw e
		// The send's own error outlives a failed re-read.
		const raced = await settledAt(io, t).catch(() => null)
		if (raced) return raced
		throw e
	}
}
