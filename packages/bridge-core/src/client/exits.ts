import type { Hash, Hex } from "viem"
import { BridgeClientError } from "./errors"
import type { ExitStatus, ExitTicket } from "./types"

/** One page of a cursor-paged query, and the cursor after its last item, which a page with items carries. */
export type Page<T, C> = { items: T[]; next?: C }

/**
 * Reads pages until one comes back empty, each asked after the cursor the one before gave. A short page is not the
 * end: how many items a page holds is the server's choice.
 * @throws Error when a page with items gives no cursor, which would read the first page again
 */
export async function allPages<T, C>(fetch: (after: C | undefined) => Promise<Page<T, C>>): Promise<T[]> {
	const out: T[] = []
	let after: C | undefined
	for (;;) {
		const page = await fetch(after)
		if (page.items.length === 0) return out
		if (page.next === undefined) throw new Error("allPages: a page with items gave no cursor")
		out.push(...page.items)
		after = page.next
	}
}

/**
 * Each ticket's index among its transaction's L2→L1 messages, the index a membership witness
 * needs. Tickets arrive in emission order; the k-th ticket with a given message hash is the k-th
 * occurrence of that hash, so identical exits in one transaction stay distinct.
 *
 * @throws BridgeClientError `RPC_INCONSISTENT` when a ticket has no matching message left
 */
export function messageIndices(ticketHashes: readonly Hex[], messagesInTx: readonly Hex[]): number[] {
	const used = new Set<number>()
	return ticketHashes.map((h) => {
		const i = messagesInTx.findIndex((m, j) => !used.has(j) && m.toLowerCase() === h.toLowerCase())
		if (i < 0) throw new BridgeClientError("RPC_INCONSISTENT")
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
	/** The ticket's witness once an Outbox root at `at` covers it. */
	witness(t: ExitTicket, at: ExitPin): Promise<W | undefined>
	/**
	 * The transaction of the portal's `ExitSettled` under the ticket's exit id up to `at`, if any; the portal
	 * emits one id at most once. Callers accept it only with {@link ExitReads.consumed} true at the same `at`:
	 * the scan is by number, so the event may come from a backend on another branch.
	 * @throws BridgeClientError `RPC_INCONSISTENT` when that event's payee, amount or label is not the
	 * ticket's, or its block is not canonical
	 */
	settledTx(t: ExitTicket, at: ExitPin): Promise<Hash | null>
	/** Whether the Outbox had consumed the pair at `at`. */
	consumed(w: ExitWitness, at: ExitPin): Promise<boolean>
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
 * The consumed flag at `at`, and the settling transaction only when consumed: the portal consumes a
 * leaf and emits its `ExitSettled` in one call, so an unconsumed leaf has no event on `at`'s branch.
 * Keyed by the leaf, it reads as unpaid an exit id the portal paid at another leaf carrying an identical
 * message; only the portal's `exitPaid` shows that.
 */
async function settledAtPin<W extends ExitWitness>(
	io: ExitReads<W>,
	t: ExitTicket,
	w: ExitWitness,
	at: ExitPin,
): Promise<{ tx: Hash | null; consumed: boolean }> {
	if (!(await io.consumed(w, at))) return { tx: null, consumed: false }
	return { tx: await io.settledTx(t, at), consumed: true }
}

/**
 * The transaction that settled `t`, read at a fresh header at or above `floor` with the ticket's
 * witness derived at that same header: an identical exit at the pair, where `t` itself is gone, is
 * not `t`'s settlement.
 */
export async function settledAt<W extends ExitWitness>(io: ExitReads<W>, t: ExitTicket, floor?: bigint): Promise<Hash | null> {
	const [tx] = await atOnePin(io, floor, async (at) => {
		const w = await io.witness(t, at)
		return w ? (await settledAtPin(io, t, w, at)).tx : null
	})
	return tx
}

/**
 * Each ticket's consumed flag and settling transaction at `at`, with each witness derived there; `null`
 * for a ticket with no witness at that header.
 * @throws BridgeClientError `RPC_INCONSISTENT` unless `at` is still canonical once the reads end, or as `settledTx` does
 */
export async function settledAllAt<W extends ExitWitness>(
	io: ExitReads<W>,
	tickets: readonly ExitTicket[],
	at: ExitPin,
): Promise<({ tx: Hash | null; consumed: boolean } | null)[]> {
	const out: ({ tx: Hash | null; consumed: boolean } | null)[] = []
	for (const t of tickets) {
		const w = await io.witness(t, at)
		out.push(w ? await settledAtPin(io, t, w, at) : null)
	}
	await io.holds(at)
	return out
}

type Decision<W extends ExitWitness> = ExitState<W> | { status: "consumed"; witness: W }

/**
 * Every read of one decision is bound to one header: the Outbox root and the consumed flag at its
 * hash, the event scan up to it. `settled` needs the portal's event under the ticket's exit id; a leaf
 * consumed with no such event at the same header (the consume and the event are one transaction) is
 * re-read once at a later header and then reported.
 * @throws BridgeClientError `RPC_INCONSISTENT` when the header moved during the reads, or as `settledTx` does
 */
export async function exitState<W extends ExitWitness>(io: ExitReads<W>, t: ExitTicket): Promise<ExitState<W>> {
	const [s, at] = await atOnePin(io, undefined, async (at): Promise<Decision<W>> => {
		const witness = await io.witness(t, at)
		if (!witness) return { status: "proving" }
		const { tx, consumed } = await settledAtPin(io, t, witness, at)
		if (tx) return { status: "settled", tx }
		return consumed ? { status: "consumed", witness } : { status: "ready", witness }
	})
	if (s.status !== "consumed") return s
	const reread = await settledAt(io, t, at.number)
	if (reread) return { status: "settled", tx: reread }
	throw new BridgeClientError("RPC_INCONSISTENT")
}

/**
 * The ticket's status at one fresh header, without the history scan that finding its settling
 * transaction takes: the Outbox lets only the portal consume the leaf, and the portal does so only in
 * the call that settles it, so the consumed flag alone tells settled from ready.
 * @throws BridgeClientError `RPC_INCONSISTENT` when the header moved during the reads
 */
export async function exitStatus<W extends ExitWitness>(io: ExitReads<W>, t: ExitTicket): Promise<ExitStatus> {
	const [status] = await atOnePin(io, undefined, async (at): Promise<ExitStatus> => {
		const witness = await io.witness(t, at)
		if (!witness) return "proving"
		return (await io.consumed(witness, at)) ? "settled" : "ready"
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
