/**
 * The pool side as the page shows it after any load, reload included. A journal record is written
 * before its Ethereum transaction and gains the hash only when the wallet returns one, so each open
 * record is read against the chain. Only the bridge's event makes it a bridge to follow, from `recover`
 * or as bridge-core's verified receipt on the record. A hash never does: the record carries its latest
 * attempt's, which can be a reverted retry while an earlier attempt is still out, and a successful
 * receipt shows that a transaction ran, not that it bridged this note. A hash pending at the RPC, or
 * mined with no event seen yet, is in flight whatever the note reads: the event read can lag the receipt,
 * and one backend can show our own spend while another still says pending. Otherwise the note decides:
 * unspent, the record is uncertain; spent with no successful receipt of ours, it was consumed elsewhere;
 * neither (exiting, or missing from the reading), its note is not known yet.
 * `recover` also runs for the connected accounts, so a mined bridge shows on a device that has no
 * journal for it.
 */
import type { Hash } from "viem"
import { sameTx } from "./bridge-machine"
import { codeOf } from "./errors"
import type { L1TxState, Session } from "./ports"
import type { AztecAddress, BridgeRecordView, PoolNoteStatus, PoolNoteView } from "./stack-types"

export interface PoolState {
	notes: PoolNoteView[]
	/** Unclaimed bridges the chain shows, to follow and claim. */
	bridges: BridgeRecordView[]
	/** Records whose transaction is pending at the RPC, or mined with no event read yet, by their note's commitment: wait, send nothing. */
	inFlight: ReadonlyMap<bigint, BridgeRecordView>
	/** Records the chain shows nothing for while their note is unspent, by commitment: check or send again. */
	uncertain: ReadonlyMap<bigint, BridgeRecordView>
	/** The same, for a note this page is sending now, by commitment: its bridge screen follows it, nothing else is sent. */
	sending: ReadonlyMap<bigint, BridgeRecordView>
	/** Records whose note was spent with neither this bridge's event nor a successful receipt of ours. */
	consumed: BridgeRecordView[]
	/** Records the chain shows nothing for while the reading shows their note neither unspent nor spent: read again. */
	unknown: BridgeRecordView[]
	/** Records in flight whose note has no row in the reading (spent, exited or missing from it): shown on their own. */
	inFlightNoRow: BridgeRecordView[]
	/**
	 * Notes gone through on this page whose fate this reading shows, by commitment, each with the hash it
	 * judged: the page lets one go only while it still holds that hash.
	 */
	released: ReadonlyMap<bigint, Hash | undefined>
	/** Each bridge's or open record's note (spent once mined), by record id: where its label and value come from. */
	noteOf: ReadonlyMap<string, PoolNoteView>
	/** Each note's nullifier, by commitment, where the reading computed them: how a bridge on screen finds its note's row. */
	nullifiers: ReadonlyMap<bigint, bigint>
	/** The session has no bridge part in this build: notes only, and no bridge to start. */
	bridgeUnavailable: boolean
}

/** Statuses of a note no bridge can spend again. */
export const GONE: ReadonlySet<PoolNoteStatus> = new Set(["spent", "exiting", "exited"])

const isOpen = (r: BridgeRecordView) => typeof r.step !== "object" && r.step !== "claimed"

/** A record bridge-core read as our own successful transaction whose event it did not see yet. */
export const isUnread = (r: BridgeRecordView) => typeof r.step === "object" && r.step.error === "MINED_UNREAD"

/** A record that `priorAttempt` answers a Submit of its note from, before anything is sent: open, or gone through unread. */
export const isPrior = (r: BridgeRecordView) => isOpen(r) || isUnread(r)

/** The RPC's answer for a record's hash; an unread record's transaction is our own, mined. */
const txOf = (r: BridgeRecordView, txs: ReadonlyMap<Hash, L1TxState>): L1TxState | undefined =>
	isUnread(r) ? "mined" : r.l1TxHash ? txs.get(r.l1TxHash) : undefined

/**
 * What an open record's attempt is on chain: a bridge to follow, pending at the RPC (or mined, its event unread),
 * unconfirmed, beaten to its note, or its note not known yet.
 */
export type PriorKind = "bridge" | "in-flight" | "uncertain" | "consumed" | "note-unread"

/**
 * What one reading shows of a note: unspent, spent (its nullifier is), or neither (an exit under way, or a note the
 * reading misses). Neither is never the converse of the other two.
 */
export type NoteReading = "unspent" | "spent" | "neither"

const READING_OF: Record<PoolNoteStatus, NoteReading> = {
	inactive: "unspent",
	pending: "unspent",
	approved: "unspent",
	revoked: "unspent",
	spent: "spent",
	exited: "spent",
	exiting: "neither",
}

export const readingOf = (n: PoolNoteView | undefined): NoteReading => (n === undefined ? "neither" : READING_OF[n.status])

/** What an open record with no live transaction of ours is, by what the same reading shows of its note. */
const BY_READING: Record<NoteReading, Exclude<PriorKind, "bridge" | "in-flight">> = {
	unspent: "uncertain",
	spent: "consumed",
	neither: "note-unread",
}

/** `seen`: the record's event, by `recover` or its verified receipt; `tx`: the RPC's answer for its hash; `reading`: its note. */
function classify(seen: boolean, tx: L1TxState | undefined, reading: NoteReading): PriorKind {
	if (seen) return "bridge"
	// Our own hash outranks any reading of the note: the spend may be this one.
	if (tx === "mined" || tx === "pending") return "in-flight"
	return BY_READING[reading]
}

const verified = (r: BridgeRecordView, recovered: BridgeRecordView | undefined) => recovered !== undefined || r.receipt !== undefined

/**
 * Whether a note's closed record shows what became of its transaction `h`, which went through unread: its
 * claim, or a reverted receipt of `h`. Never `CONSUMED_ELSEWHERE`: a held note was spent by its own bridge,
 * our successful transaction or a verified event of an earlier copy of it, so that code may be that spend
 * read without its hash. Holding is the safe side: a note spent either way can never be sent again.
 */
export function settlesMined(r: BridgeRecordView, h: Hash | undefined): boolean {
	return r.step === "claimed" || (typeof r.step === "object" && r.step.error === "REVERTED" && sameTx(r.l1TxHash, h))
}

const reverted = (h: Hash | undefined, txs: ReadonlyMap<Hash, L1TxState>) => h !== undefined && txs.get(h) === "reverted"

/**
 * A record as one gone through with `h`, its result unread: an earlier transaction's hash and verified receipt
 * go, and with no `h` it names no transaction.
 */
const asUnread = ({ l1TxHash: _, receipt: __, ...r }: BridgeRecordView, h: Hash | undefined): BridgeRecordView => ({
	...r,
	...(h ? { l1TxHash: h } : {}),
	step: { error: "MINED_UNREAD" },
})

/**
 * Whether a reading shows what became of a note gone through with hash `h`: its bridge (by `recover` or a
 * verified receipt), a closed record that `settlesMined`, or a reverted receipt of `h`. A transaction the
 * RPC does not show is no proof it left.
 */
const showsFate = (
	nullifier: bigint,
	mine: readonly BridgeRecordView[],
	recovered: readonly BridgeRecordView[],
	txs: ReadonlyMap<Hash, L1TxState>,
	h: Hash | undefined,
) => recovered.some((x) => x.nullifier === nullifier) || mine.some((r) => r.receipt !== undefined || settlesMined(r, h)) || reverted(h, txs)

/**
 * Whether a reading shows the bridge of the very transaction `h`: a recovered bridge of the note with hash `h`,
 * a record whose verified receipt is `h`'s, or a claimed record of `h`. Unlike `showsFate`, nothing here holds
 * for a transaction the reading did not name. Never a revert: a hash names the signed transaction, not one
 * execution of it, so a revert read before the hold may predate its successful inclusion; a revert frees only
 * a hold the reading judged.
 */
const namesFate = (nullifier: bigint, mine: readonly BridgeRecordView[], recovered: readonly BridgeRecordView[], h: Hash | undefined) =>
	recovered.some((x) => x.nullifier === nullifier && sameTx(x.l1TxHash, h)) ||
	mine.some((r) => sameTx(r.receipt?.l1TxHash, h) || (r.step === "claimed" && sameTx(r.l1TxHash, h)))

/**
 * How a reading lets note `c` go: on a fate naming `latest`'s hash, else on one judged against `judged`'s,
 * with that hash; `null` while it stays held. Tagged, since a caller may pass one snapshot as both.
 */
type Gone = { readonly via: "latest" | "judged"; readonly hash: Hash | undefined }

function goneOn(
	c: bigint,
	nullifier: bigint,
	mine: readonly BridgeRecordView[],
	at: {
		recovered: readonly BridgeRecordView[]
		txs: ReadonlyMap<Hash, L1TxState>
		judged: ReadonlyMap<bigint, Hash | undefined>
		latest: ReadonlyMap<bigint, Hash | undefined>
	},
): Gone | null {
	if (at.latest.has(c) && namesFate(nullifier, mine, at.recovered, at.latest.get(c))) return { via: "latest", hash: at.latest.get(c) }
	if (at.judged.has(c) && showsFate(nullifier, mine, at.recovered, at.txs, at.judged.get(c)))
		return { via: "judged", hash: at.judged.get(c) }
	return null
}

/**
 * The one transaction whose recovered bridge a note held under `h` may list after a reading that let it go as
 * `gone` (`null`: none, `undefined`: any), as `readMined` names it in `bridgeOf`.
 */
function onlyBridge(gone: Gone | null, h: Hash | undefined) {
	if (!h) return undefined
	if (gone?.via === "latest") return h
	return gone?.hash === h ? undefined : null
}

/** The records a note's row reads from: its open ones, else its last. */
const shownRecords = (mine: readonly BridgeRecordView[]) => (mine.some(isOpen) ? mine.filter(isOpen) : mine.slice(-1))

/**
 * The notes gone through on this page, by commitment, with their hash when known: `judged` before the reading's
 * first read, whose hashes it read the chain for, and `latest` once its reads are in. A note goes on a fate
 * that names `latest`'s hash (`namesFate`), or on any fate judged against `judged`'s hash (`showsFate`), and
 * carries the hash it went on, so the page lets it go only while it still holds that one: a hold the reading
 * never judged goes only on its own transaction's bridge or claim. Each note `latest` holds that does not go
 * reads as gone through, unread, with `latest`'s hash (`shownRecords`). `bridgeOf` names, by nullifier, the one
 * transaction whose recovered bridge a note may list: its own, once it went on that transaction's bridge or
 * claim, since a nullifier is spent once; none (`null`) while a known hash still holds it. An unread record
 * keeps its own hash, which core read from the transaction that went through.
 */
function readMined(
	records: readonly BridgeRecordView[],
	recovered: readonly BridgeRecordView[],
	notes: ReadonlyMap<bigint, PoolNoteView>,
	txs: ReadonlyMap<Hash, L1TxState>,
	judged: ReadonlyMap<bigint, Hash | undefined>,
	latest: ReadonlyMap<bigint, Hash | undefined>,
): {
	records: readonly BridgeRecordView[]
	released: ReadonlyMap<bigint, Hash | undefined>
	bridgeOf: ReadonlyMap<bigint, Hash | null>
} {
	const released = new Map<bigint, Hash | undefined>()
	const relabel = new Map<string, Hash | undefined>()
	const bridgeOf = new Map<bigint, Hash | null>()
	for (const [nullifier, { commitment: c }] of notes) {
		if (!judged.has(c) && !latest.has(c)) continue
		const mine = records.filter((r) => r.nullifier === nullifier)
		const gone = goneOn(c, nullifier, mine, { recovered, txs, judged, latest })
		if (gone) released.set(c, gone.hash)
		const h = latest.get(c)
		const only = onlyBridge(gone, h)
		if (only !== undefined) bridgeOf.set(nullifier, only)
		if (!latest.has(c) || (gone && gone.hash === h)) continue
		for (const r of shownRecords(mine)) relabel.set(r.id, h)
	}
	const shown = records.map((r) => (relabel.has(r.id) && !isUnread(r) ? asUnread(r, relabel.get(r.id)) : r))
	return { records: shown, released, bridgeOf }
}

/**
 * `all` is `recover` for the recipients, `notes` maps each note's nullifier to the note, spent ones included,
 * `txs` holds the RPC's answer for each open record's hash and each held one's, `submitting` lists the notes this page
 * is sending now. A send waiting on its wallet has a record with no hash, which is unconfirmed only once
 * no live Submit owns it. `judged` and `latest` are as `readMined` reads them.
 */
export function reconcile(
	journal: readonly BridgeRecordView[],
	all: readonly BridgeRecordView[],
	notes: ReadonlyMap<bigint, PoolNoteView>,
	txs: ReadonlyMap<Hash, L1TxState>,
	submitting: ReadonlySet<bigint> = new Set(),
	judged: ReadonlyMap<bigint, Hash | undefined> = new Map(),
	latest: ReadonlyMap<bigint, Hash | undefined> = judged,
): Pick<PoolState, "bridges" | "inFlight" | "uncertain" | "sending" | "consumed" | "unknown" | "inFlightNoRow" | "released"> {
	const { records, released, bridgeOf } = readMined(journal, all, notes, txs, judged, latest)
	// Any other bridge `recover` answers for such a note is another transaction's, which only a lagging node or a
	// reorganisation leaves there. A still-held note has no recovered bridge of its own hash (`namesFate` would
	// have let it go); a note freed on other evidence, or held with no hash, keeps every bridge of its note.
	const recovered = all.filter((x) => {
		const only = bridgeOf.get(x.nullifier)
		return only === undefined || (only !== null && sameTx(x.l1TxHash, only))
	})
	const sorted = sortOpen(records, recovered, notes, txs, submitting)
	const known = new Set(records.map((r) => r.id))
	sorted.bridges.push(...recovered.filter((x) => !known.has(x.id)))
	return { ...sorted, released }
}

interface Sorted {
	bridges: BridgeRecordView[]
	inFlight: Map<bigint, BridgeRecordView>
	uncertain: Map<bigint, BridgeRecordView>
	sending: Map<bigint, BridgeRecordView>
	consumed: BridgeRecordView[]
	unknown: BridgeRecordView[]
	inFlightNoRow: BridgeRecordView[]
}

/** Each open or held record by what `classify` makes of it, under its note's commitment where it has one. */
function sortOpen(
	records: readonly BridgeRecordView[],
	recovered: readonly BridgeRecordView[],
	notes: ReadonlyMap<bigint, PoolNoteView>,
	txs: ReadonlyMap<Hash, L1TxState>,
	submitting: ReadonlySet<bigint>,
): Sorted {
	const out: Sorted = {
		bridges: [],
		inFlight: new Map(),
		uncertain: new Map(),
		sending: new Map(),
		consumed: [],
		unknown: [],
		inFlightNoRow: [],
	}
	for (const r of records.filter((x) => isOpen(x) || isUnread(x))) {
		const seen = recovered.find((x) => x.id === r.id)
		const note = notes.get(r.nullifier)
		const kind = classify(verified(r, seen), txOf(r, txs), readingOf(note))
		if (kind === "bridge") out.bridges.push(seen ?? r)
		else if (kind === "consumed") out.consumed.push(r)
		else if (kind === "note-unread") out.unknown.push(r)
		else keyed(out, r, kind, note, submitting)
	}
	return out
}

/** A record in flight or unconfirmed, by its note's commitment; one in flight whose note has no row is also listed alone. */
function keyed(
	out: Sorted,
	r: BridgeRecordView,
	kind: "in-flight" | "uncertain",
	note: PoolNoteView | undefined,
	submitting: ReadonlySet<bigint>,
) {
	// Our own transaction is out whatever the reading, and a note with no row cannot show it.
	if (kind === "in-flight" && (note === undefined || readingOf(note) === "spent")) out.inFlightNoRow.push(r)
	if (note === undefined) return
	const sendingNow = kind === "uncertain" && submitting.has(note.commitment)
	;(sendingNow ? out.sending : kind === "in-flight" ? out.inFlight : out.uncertain).set(note.commitment, r)
}

/**
 * What the driver holds from a reading, for `hold`: the notes pending at the RPC, those unconfirmed or still
 * sending, and those gone through on this page that it lets go.
 */
export function holdsOf(p: Pick<PoolState, "inFlight" | "uncertain" | "sending" | "released"> | undefined): {
	inFlight: ReadonlySet<bigint>
	unsettled: ReadonlySet<bigint>
	released: ReadonlyMap<bigint, Hash | undefined>
} {
	return {
		inFlight: new Set(p?.inFlight.keys()),
		unsettled: new Set([...(p?.uncertain.keys() ?? []), ...(p?.sending.keys() ?? [])]),
		released: new Map(p?.released),
	}
}

export interface Prior {
	kind: PriorKind
	/** The chain's copy when `recover` found it, else the journal's. */
	record: BridgeRecordView
}

/**
 * What Check again found for a note: a `Prior`, a `closed` record (the note's last, when none is open)
 * with what the same reading shows of the note, or, with no record at all, what the chain shows for the note.
 */
export type Found =
	| { kind: "bridge"; record: BridgeRecordView }
	| { kind: "closed"; record: BridgeRecordView; reading: NoteReading }
	| { kind: Exclude<PriorKind, "bridge">; record?: BridgeRecordView }

async function journalOf(session: Session, commitment: bigint, journal?: readonly BridgeRecordView[]) {
	const [nullifier, records, notes] = await Promise.all([session.nullifierOf(commitment), journal ?? session.records(), session.notes()])
	const note = notes.find((n) => n.commitment === commitment)
	const reading = readingOf(note)
	return { nullifier, mine: records.filter((x) => x.nullifier === nullifier), reading }
}

async function readOpen(session: Session, r: BridgeRecordView, reading: NoteReading): Promise<Prior> {
	const [recovered, tx] = await Promise.all([session.recover(r.recipient), r.l1TxHash ? session.l1TxState(r.l1TxHash) : undefined])
	const seen = recovered.find((x) => x.id === r.id)
	return { kind: classify(verified(r, seen), tx, reading), record: seen ?? r }
}

/**
 * A record read as gone through, unread, as `reconcile` reads it: its bridge once `recover` sees the event,
 * else `closed`, also when `recover` fails, since what the record says stands without it.
 */
async function readUnread(session: Session, r: BridgeRecordView, reading: NoteReading): Promise<Found> {
	const seen = await session.recover(r.recipient).then(
		(found) => found.find((x) => x.id === r.id),
		() => undefined,
	)
	return seen ? { kind: "bridge", record: seen } : { kind: "closed", record: r, reading }
}

/**
 * The note's open journal record, read against the chain exactly as `reconcile` reads it; else its record
 * read as gone through, unread, as `readUnread` reads it; `null` when it has neither. `journal`, when given,
 * is read in place of the session's records: a caller that chose the note on a snapshot classifies that same
 * snapshot, so a record that moves in between is read against the chain, never dropped.
 */
export async function priorAttempt(session: Session, commitment: bigint, journal?: readonly BridgeRecordView[]): Promise<Found | null> {
	const { mine, reading } = await journalOf(session, commitment, journal)
	const r = mine.find(isOpen)
	if (r) return readOpen(session, r, reading)
	const unread = mine.find(isUnread)
	return unread ? readUnread(session, unread, reading) : null
}

/**
 * Check again's reading, which sends nothing: the open record as `priorAttempt` reads it; else the
 * note's last record (a revert, say; one read gone through, unread, as `readUnread` reads it); else, with
 * none left (a journal cleared elsewhere), `recover` for `recipient` and the note, as `classify` reads a
 * record with no hash.
 */
export async function checkAttempt(session: Session, commitment: bigint, recipient: AztecAddress): Promise<Found> {
	const { nullifier, mine, reading } = await journalOf(session, commitment)
	const open = mine.find(isOpen)
	if (open) return readOpen(session, open, reading)
	const last = mine.at(-1)
	if (last) return isUnread(last) ? readUnread(session, last, reading) : { kind: "closed", record: last, reading }
	const seen = (await session.recover(recipient)).find((x) => x.nullifier === nullifier)
	if (seen) return { kind: "bridge", record: seen }
	return { kind: BY_READING[reading] }
}

/**
 * Reads notes, records and what the chain shows for them; `connected` are the Aztec accounts to recover
 * for, `submitting` the notes this page is sending now (read after the records, so a send that
 * settles meanwhile is not taken for a live one), and `mined` those gone through on this page, as
 * `reconcile` takes them.
 */
export async function readPool(
	session: Session,
	connected: readonly AztecAddress[],
	submitting: () => ReadonlySet<bigint> = () => new Set(),
	mined: () => ReadonlyMap<bigint, Hash | undefined> = () => new Map(),
): Promise<PoolState> {
	const judged = mined()
	const [notes, records] = await Promise.all([session.notes(), journal(session)])
	const notesOnly = (bridgeUnavailable: boolean): PoolState => ({
		notes,
		bridges: [],
		inFlight: new Map(),
		uncertain: new Map(),
		sending: new Map(),
		consumed: [],
		unknown: [],
		inFlightNoRow: [],
		released: new Map(),
		noteOf: new Map(),
		nullifiers: new Map(),
		bridgeUnavailable,
	})
	if (records === null) return notesOnly(true)
	const open = records.filter(isOpen)
	// A record read as gone through, unread, is held as one in flight, so it is read with the open ones.
	const held = [...open, ...records.filter(isUnread)]
	const recipients = [...new Set([...connected, ...held.map((r) => r.recipient)])]
	// A note held here, before the reading or since, is read even then: its closed record alone can let it go.
	if (recipients.length === 0 && judged.size === 0 && mined().size === 0) return notesOnly(false)
	const hashes = [...new Set([...open.map((r) => r.l1TxHash), ...judged.values()].filter((h): h is Hash => h !== undefined))]
	const [nullifiers, recovered, states] = await Promise.all([
		Promise.all(notes.map((n) => session.nullifierOf(n.commitment))),
		Promise.all(recipients.map((a) => session.recover(a))),
		Promise.all(hashes.map((h) => session.l1TxState(h))),
	])
	const byNullifier = new Map(notes.map((n, i) => [nullifiers[i] as bigint, n]))
	const txs = new Map(hashes.map((h, i) => [h, states[i] as L1TxState]))
	// Read again, as `submitting` is: a note held meanwhile goes only on its own bridge (`namesFate`).
	const found = reconcile(records, recovered.flat(), byNullifier, txs, submitting(), judged, mined())
	const noteOf = new Map(
		[...held, ...found.inFlight.values(), ...found.bridges].flatMap((r) => {
			const note = byNullifier.get(r.nullifier)
			return note ? [[r.id, note] as const] : []
		}),
	)
	const byCommitment = new Map(notes.map((n, i) => [n.commitment, nullifiers[i] as bigint]))
	return { notes, noteOf, nullifiers: byCommitment, ...found, bridgeUnavailable: false }
}

/** The session's journal, or `null` when this build's session has no bridge part. */
async function journal(session: Session): Promise<BridgeRecordView[] | null> {
	try {
		return await session.records()
	} catch (err) {
		if (codeOf(err) === "BRIDGE_UNAVAILABLE") return null
		throw err
	}
}
