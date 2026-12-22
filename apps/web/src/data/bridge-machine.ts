/**
 * One bridge's state on screen, as a pure reducer over `UiStep = "preparing" | BridgeStep`. The
 * driver (`bridge-driver.ts`) dispatches the events; an event that does not fit the current state
 * leaves it unchanged, which is how a second Submit is ignored.
 */
import type { Address, Hash, Hex } from "viem"
import type { AztecAddress, BridgeRecordView, BridgeStep, StaleRootCode } from "./stack-types"
import type { UiCode } from "./errors"
import type { Attempt } from "./ports"
import { sameRecord } from "./receipt"

export type UiStep = "preparing" | BridgeStep
export type PlainStep = Exclude<UiStep, { error: string }>

/** What is happening inside the step; `ready` means it is the user's move (Submit, or Claim). */
export type Phase = "idle" | "preflight" | "ready" | "starting" | "proving" | "sending" | "waiting" | "pending" | "done" | "failed"

/** The one next action a failure allows; "check" only reads (Check again), and "none" offers nothing. */
export type Offer = "prove-again" | "send-again" | "prepare-again" | "claim" | "switch-chain" | "switch-account" | "check" | "none"

export interface Failure {
	code: UiCode
	during: PlainStep
	offer: Offer
	stale?: StaleRootCode | null
	/** Untrusted text from the chain (a revert reason); it reaches the screen only through `revertCopy`. */
	reason?: string
	l1TxHash?: Hash
	/** The stop came while following a bridge already sent: it offers no send, and its code names only the cause. */
	afterSend?: true
	/** The stop's attempt, which may be out, by amount and Aztec account: Check again looks there; Send again, if offered, repeats it. */
	intent?: { amount: bigint; recipient: AztecAddress }
}

/** A passed preflight: valid for this recipient and Aztec epoch, from `at` on the injected timer. */
export interface PreflightBinding {
	recipient: AztecAddress
	epoch: number
	at: number
}

/**
 * What a frozen send refused for a changed wallet names to switch back to, each only once it moved: the
 * account its screen showed (`null`: it showed none), the owner, and the network.
 */
export interface Drift {
	account?: Address | null
	owner?: Address
	chainId?: number
}

export type Notice =
	| { kind: "reproving"; code: StaleRootCode }
	| { kind: "refused"; code: UiCode; drift?: Drift }
	| { kind: "declined" }
	| { kind: "claim-declined" }

/**
 * A pick's place: `picked` until its run settles, then `bridged` (and later `claimed`), `open` (verified
 * unsent, so it may go again), `unconfirmed` (a send may still land) or `closed` (spent elsewhere).
 */
export type PickState = "picked" | "bridged" | "claimed" | "open" | "unconfirmed" | "closed"

/**
 * A bridged pick's claim: its message not ready yet, ready, being sent, one that may have gone out and is
 * never resent, or `unread` once the wait for its message failed, until Check again waits again.
 */
export type ClaimStage = "waiting" | "ready" | "sending" | "pending" | "unread"

export interface BatchPick {
	/** The note's commitment and the amount it was picked for; a resend keeps both. */
	readonly note: bigint
	readonly amount: bigint
	readonly state: PickState
	/** The journal's or the chain's record: a bridged pick's to follow and claim, an unconfirmed one's to retry. */
	readonly record?: BridgeRecordView
	/** Why it is open, unconfirmed or closed. */
	readonly code?: UiCode
	readonly l1TxHash?: Hash
	readonly stale?: StaleRootCode | null
	/** Untrusted text from the chain; it reaches the screen only through `revertCopy`. */
	readonly reason?: string
	readonly claim?: ClaimStage
	readonly claimTx?: Hex | null
}

export type BridgedPick = BatchPick & { record: BridgeRecordView }

const bridgedPick = (p: BatchPick): p is BridgedPick => p.state === "bridged" && p.record !== undefined

/**
 * Whether the pick proves its bridge exists: bridged or claimed, with the record read so. Any other pick's
 * record (an unconfirmed one's, even verified; a spent-elsewhere one's) proves nothing of this bridge.
 */
export const provesBridge = (p: BatchPick): p is BridgedPick => (p.state === "bridged" || p.state === "claimed") && p.record !== undefined

/**
 * A pick's amount wherever the screen shows it: once it proves its bridge, its record's, which its claim
 * mints; otherwise the amount it was picked for, which Send the rest binds (an unconfirmed pick's Send
 * again repeats its record, whose amount its row shows beside it).
 */
export const pickAmount = (p: BatchPick): bigint => (provesBridge(p) ? p.record.amount : p.amount)

/** A pick that keeps its settled batch stopped: not sent, unconfirmed, spent elsewhere, or its claim's readiness unread. */
export const stalls = (p: BatchPick): boolean =>
	p.state === "open" || p.state === "unconfirmed" || p.state === "closed" || p.claim === "unread"

/** A claim chunk of the batch is with the Aztec wallet: no send of the batch starts until it settles. */
export const claimOut = (b: BatchRun): boolean => b.picks.some((p) => p.claim === "sending")

/**
 * The picks one claim carries: ready, accepted by `free` (the driver's check that no claim of the page
 * holds the record), of the first one's recipient, at most `max`.
 */
export function readyChunk(picks: readonly BatchPick[], max: number, free: (p: BridgedPick) => boolean = () => true): BridgedPick[] {
	const ready = picks.filter(bridgedPick).filter((p) => p.claim === "ready" && free(p))
	const to = ready[0]?.record.recipient
	return ready.filter((p) => p.record.recipient === to).slice(0, max)
}

/** What was learned of one pick. A patch with a `state` is the pick's whole new place; one without changes only what it names. */
export type PickPatch = { readonly note: bigint } & Partial<Omit<BatchPick, "note" | "amount">>

/** One bridge of several notes, kept while the screen is open, so every pick shows whatever its sends did. */
export interface BatchRun {
	/** Every note picked at Submit, in pick order. */
	picks: readonly BatchPick[]
	recipient: AztecAddress
	/** Proofs made of `of` in the run under way, or the last one. */
	proved: number
	of: number
	/** The last run's Ethereum transaction, once the wallet returned it. */
	l1TxHash: Hash | null
	/** From a run's start until it settles; only a settled batch sends its open picks again. */
	running: boolean
	/** Rebuilt from records after a reload: each pick's claim readiness is waited on alone, so none holds another. */
	readBack?: true
	/** The page chose the local demo's dev account as the run's sender, which asks no one. */
	demo?: true
}

export interface BridgeMachine {
	step: UiStep
	phase: Phase
	/** In `preflight`, the recipient check has answered and the proving files are loading. */
	warming: boolean
	binding: PreflightBinding | null
	attempt: Attempt | null
	record: BridgeRecordView | null
	failure: Failure | null
	/** Oldest first, at most `MAX_NOTICES`. */
	notices: readonly Notice[]
	/** A claim that may have gone out: the chain dropped it or the wallet never answered; never resent by the page. Its hash when known. */
	claimTx: Hex | null
	/** The Ethereum transaction's hash once the wallet returns it, before its receipt. */
	l1TxHash: Hash | null
	/**
	 * A bridge of several notes. A run moves `step` and `phase` from Submit to the wallet's answer as one
	 * note's would; once it settles they return to `preparing`/`idle` (unless it failed), and each pick
	 * carries its own state.
	 */
	batch: BatchRun | null
}

export type BridgeEvent =
	| { type: "preflight" }
	/** The preflight's recipient check answered; the proving files load before it is done. */
	| { type: "warming" }
	| { type: "preflighted"; binding: PreflightBinding }
	| { type: "invalidate" }
	| { type: "refused"; code: UiCode; drift?: Drift }
	| { type: "submit"; attempt: Attempt }
	| { type: "proving" }
	| { type: "proved" }
	| { type: "reproving"; code: StaleRootCode }
	| { type: "handoff" }
	| { type: "sent"; txHash: Hash }
	| { type: "declined" }
	| { type: "record"; record: BridgeRecordView }
	| { type: "claimable" }
	| { type: "claiming" }
	| { type: "claim-declined" }
	| { type: "claim-pending"; txHash: Hex | null }
	| { type: "claimed" }
	| { type: "failed"; failure: Failure }
	| { type: "reset" }
	/** A run of several notes starts; on a settled batch, its picks with these notes go again. */
	| { type: "batch"; attempts: readonly Attempt[] }
	/** Bridges read back from records, one recipient's, shown and claimed as one batch; only on a fresh screen. */
	| { type: "read-back"; recipient: AztecAddress; picks: readonly BridgedPick[] }
	| { type: "batch-proved" }
	| { type: "batch-settled"; picks: readonly PickPatch[] }
	/** `pressed`: a Send the rest press placed these and sent nothing; its refusal is the reducer's (`pressedPicks`). */
	| { type: "picks"; picks: readonly PickPatch[]; notice?: Notice; pressed?: true }

export const MAX_NOTICES = 12

export const initialBridge: BridgeMachine = {
	step: "preparing",
	phase: "idle",
	warming: false,
	binding: null,
	attempt: null,
	record: null,
	failure: null,
	notices: [],
	claimTx: null,
	l1TxHash: null,
	batch: null,
}

/** The offer that follows each outcome code before the handoff; anything unlisted offers a fresh proof (`offerFor`). */
const OFFERS: Partial<Record<UiCode, Offer>> = {
	UNCERTAIN: "send-again",
	IN_FLIGHT: "none",
	CONSUMED_ELSEWHERE: "none",
	// Only a new reading places the note: Check again, never a send.
	NOTE_UNREAD: "check",
	UNKNOWN: "none",
	MINED_UNREAD: "none",
	NOT_GRANTED: "none",
	NOT_CLAIMABLE: "none",
	CHAIN_MISMATCH: "switch-chain",
	SENDER_IS_OWNER: "switch-account",
	CONTEXT_CHANGED: "prepare-again",
	RECIPIENT_INVALID: "prepare-again",
	RECIPIENT_NOT_IN_WALLET: "prepare-again",
	FEE_PATH_FAILED: "prepare-again",
	SPONSOR_SHORT: "prepare-again",
	CLAIM_REVERTED: "claim",
	CLAIM_FAILED: "claim",
}

/**
 * Each stage past the Ethereum handoff, where a send may be out or have landed, and what its stops offer: Check again
 * while the send is unconfirmed or its bridge awaits Aztec (a read, which for a verified bridge waits on its message
 * again), Claim again at a claim, nothing once claimed.
 */
const AFTER_SEND: Readonly<Partial<Record<PlainStep, Offer>>> = {
	submitted: "check",
	mined: "check",
	claimable: "check",
	claiming: "claim",
	claimed: "none",
}

/** At the handoff's own stage, the outcomes that say the send did not land, and the send each allows. */
const UNLANDED: Partial<Record<UiCode, Offer>> = { UNCERTAIN: "send-again", REVERTED: "prove-again" }

/**
 * The offer that follows a stop with `code` at stage `during`. Before the handoff, nothing can be out: `OFFERS`, and
 * any other code proves again. After it, never a send of the stop's own accord: at `submitted` only `UNLANDED`'s, and
 * `OFFERS`' reads; a verified bridge offers Check again; a claim, Claim again.
 */
export function offerFor(code: UiCode, during: PlainStep): Offer {
	const after = AFTER_SEND[during]
	if (after === undefined) return OFFERS[code] ?? "prove-again"
	if (during !== "submitted") return after
	const listed = OFFERS[code]
	return UNLANDED[code] ?? (listed === undefined || RETRY.includes(listed) ? after : listed)
}

/** Offers whose button submits the attempt again, so they need the amount and recipient it was frozen with. */
export const RESUBMITS: ReadonlySet<Offer> = new Set(["prove-again", "send-again", "switch-chain", "switch-account"])

const RESELECTS: ReadonlySet<Offer> = new Set(["prove-again", "prepare-again", "switch-chain", "switch-account"])

/**
 * A failure before the handoff that a new attempt may follow, other than Send again: nothing of it can
 * be out, so the main form picks its notes again for the amount it shows rather than resending the
 * frozen attempt. Send again keeps the earlier attempt's intent, which the journal binds.
 */
export const reselects = (s: BridgeMachine): boolean =>
	s.failure !== null && (s.failure.during === "preparing" || s.failure.during === "prepared") && RESELECTS.has(s.failure.offer)

const isError = (step: UiStep): step is { error: string } => typeof step === "object"
const at = (s: BridgeMachine, step: PlainStep, ...phases: Phase[]) => !isError(s.step) && s.step === step && phases.includes(s.phase)
const failedWith = (s: BridgeMachine, ...offers: Offer[]) => s.phase === "failed" && s.failure !== null && offers.includes(s.failure.offer)
const notice = (s: BridgeMachine, n: Notice): BridgeMachine => ({ ...s, notices: [...s.notices, n].slice(-MAX_NOTICES) })

const PHASE_OF: Record<PlainStep, Phase> = {
	preparing: "idle",
	prepared: "sending",
	submitted: "waiting",
	mined: "waiting",
	claimable: "ready",
	claiming: "sending",
	claimed: "done",
}

/**
 * A record read back from the session: its step is the chain's, so it replaces what the page assumed, and its
 * transaction is the screen's, none when it names none, never one the screen showed before it.
 */
function fromRecord(s: BridgeMachine, record: BridgeRecordView): BridgeMachine {
	const l1TxHash = record.l1TxHash ?? null
	if (!isError(record.step)) return { ...s, record, l1TxHash, step: record.step, phase: PHASE_OF[record.step], failure: null }
	const { error } = record.step
	const code = (error === "REVERTED" || error === "MINED_UNREAD" ? error : "UNKNOWN") satisfies UiCode
	const failure: Failure = {
		code,
		during: "submitted",
		offer: offerFor(code, "submitted"),
		...(record.l1TxHash ? { l1TxHash: record.l1TxHash } : {}),
	}
	return { ...s, record, l1TxHash, step: { error: code }, phase: "failed", failure }
}

/** The wallet has been asked to send and has not answered (no hash yet): replacing this screen would strand it. */
export const awaitsWallet = (s: BridgeMachine): boolean => at(s, "submitted", "waiting") && s.l1TxHash === null

/** Failures a new attempt may follow; "none" and "claim" never lead back to a spend. */
const RETRY: Offer[] = ["prove-again", "send-again", "prepare-again", "switch-chain", "switch-account"]
const canPreflight = (s: BridgeMachine) => at(s, "preparing", "idle", "ready", "starting") || failedWith(s, ...RETRY)
/** The driver re-runs a missing or stale preflight itself, so a Submit needs no binding here. */
const canSubmit = (s: BridgeMachine) => (at(s, "preparing", "idle", "preflight", "ready") && s.attempt === null) || failedWith(s, ...RETRY)
const canBatch = (s: BridgeMachine) => (s.batch === null ? canSubmit(s) : !s.batch.running)

const picked = (a: Attempt): BatchPick => ({ note: a.note, amount: a.amount, state: "picked" })

function startBatch(s: BridgeMachine, attempts: readonly Attempt[]): BridgeMachine {
	const [first] = attempts
	if (!first || !canBatch(s)) return s
	const again = new Map(attempts.map((a) => [a.note, a]))
	const kept = (s.batch?.picks ?? []).map((p) => {
		const a = again.get(p.note)
		return a ? picked(a) : p
	})
	const known = new Set(kept.map((p) => p.note))
	const picks = [...kept, ...attempts.filter((a) => !known.has(a.note)).map(picked)]
	const batch: BatchRun = {
		picks,
		recipient: first.recipient,
		proved: 0,
		of: attempts.length,
		l1TxHash: null,
		running: true,
		...(first.demo ? { demo: true } : {}),
	}
	return { ...s, step: "preparing", phase: "starting", attempt: null, record: null, failure: null, l1TxHash: null, batch }
}

/** A claimed pick never moves again. */
function patched(b: BatchRun, patches: readonly PickPatch[]): BatchRun {
	const by = new Map(patches.map((p) => [p.note, p]))
	const picks = b.picks.map((p): BatchPick => {
		const u = by.get(p.note)
		if (!u || p.state === "claimed") return p
		return u.state !== undefined ? { amount: p.amount, ...u, state: u.state } : { ...p, ...u }
	})
	return { ...b, picks }
}

/**
 * A settled batch's failure stops describing it once a claim chunk starts, or once no pick stalls the
 * batch: what it reported has since been read again or sent again.
 */
const outlived = (b: BatchRun, patches: readonly PickPatch[]) =>
	!b.running && (patches.some((p) => p.claim === "sending") || !b.picks.some(stalls))

/** Two transaction hashes, both known, naming the same transaction. */
export const sameTx = (a: Hash | null | undefined, b: Hash | null | undefined): boolean => !!a && !!b && a.toLowerCase() === b.toLowerCase()

/** Whether `p` holds a stop saying a transaction went through: it read gone through with the stop's own hash. A stop with no hash is held by none. */
export const holdsStop = (p: BatchPick, stop: Failure | null): boolean =>
	stop?.code === "MINED_UNREAD" && p.code === "MINED_UNREAD" && sameTx(p.l1TxHash, stop.l1TxHash)

/**
 * Whether such a stop still describes the batch: a pick holds it, or an unconfirmed pick may still be its
 * transaction's (with a hashless stop, one read gone through may be too). Nothing else clears it.
 */
const stands = (picks: readonly BatchPick[], stop: Failure): boolean =>
	picks.some((p) => holdsStop(p, stop) || (p.state === "unconfirmed" && (p.code !== "MINED_UNREAD" || !stop.l1TxHash)))

/** A stop saying a transaction went through goes only on evidence: a reading released the pick that held it, or no pick can hold it. */
const released = (stop: Failure, before: readonly BatchPick[], after: readonly BatchPick[]): boolean =>
	(before.some((p) => holdsStop(p, stop)) && !after.some((p) => holdsStop(p, stop))) || !stands(after, stop)

const cleared = (s: BridgeMachine, batch: BatchRun): BridgeMachine => ({ ...s, step: "preparing", phase: "idle", failure: null, batch })

function patchPicks(s: BridgeMachine, b: BatchRun, patches: readonly PickPatch[]): BridgeMachine {
	const batch = patched(b, patches)
	if (!s.failure) return { ...s, batch }
	const gone = s.failure.code === "MINED_UNREAD" ? released(s.failure, b.picks, batch.picks) : outlived(batch, patches)
	return gone ? cleared(s, batch) : { ...s, batch }
}

/**
 * A Send the rest press that placed held picks and sent nothing: only picks the screen still shows open move, none
 * beside a run, and the refusal names the first that does. The batch reads as a run stopped before its proofs, whose
 * start clears the stop before it, save one saying a transaction went through that a pick still holds (`settleBatch`).
 */
function pressedPicks(s: BridgeMachine, b: BatchRun, patches: readonly PickPatch[]): BridgeMachine {
	const open = patches.filter((u) => b.picks.some((p) => p.note === u.note && p.state === "open"))
	const code = open[0]?.code
	if (b.running || code === undefined) return s
	const batch = patched({ ...b, proved: 0, of: open.length }, open)
	const kept = s.failure?.code === "MINED_UNREAD" && stands(batch.picks, s.failure)
	return notice(kept ? { ...s, batch } : cleared(s, batch), { kind: "refused", code })
}

const settleBatch = (s: BridgeMachine, patches: readonly PickPatch[]): BridgeMachine => {
	if (!s.batch?.running) return s
	const batch = { ...patched(s.batch, patches), running: false }
	if (s.phase !== "failed") return { ...s, step: "preparing", phase: "idle", batch }
	return s.failure?.code === "MINED_UNREAD" && !stands(batch.picks, s.failure) ? cleared(s, batch) : { ...s, batch }
}

type Handlers = { [K in BridgeEvent["type"]]: (s: BridgeMachine, e: Extract<BridgeEvent, { type: K }>) => BridgeMachine }

const HANDLERS: Handlers = {
	preflight: (s) => (canPreflight(s) ? { ...s, step: "preparing", phase: "preflight", warming: false, binding: null, failure: null } : s),
	warming: (s) => (at(s, "preparing", "preflight") ? { ...s, warming: true } : s),
	preflighted: (s, e) =>
		at(s, "preparing", "preflight") ? { ...s, phase: s.attempt || s.batch?.running ? "starting" : "ready", binding: e.binding } : s,
	invalidate: (s) =>
		at(s, "preparing", "idle", "preflight", "ready") && s.attempt === null ? { ...s, phase: "idle", binding: null } : s,
	refused: (s, e) => notice(s, { kind: "refused", code: e.code, ...(e.drift ? { drift: e.drift } : {}) }),
	submit: (s, e) =>
		canSubmit(s)
			? { ...s, step: "preparing", phase: "starting", attempt: e.attempt, failure: null, record: null, l1TxHash: null, batch: null }
			: s,
	proving: (s) => (at(s, "preparing", "starting") ? { ...s, phase: "proving" } : s),
	proved: (s) => (at(s, "preparing", "proving") ? { ...s, step: "prepared", phase: "sending" } : s),
	reproving: (s, e) => (at(s, "prepared", "sending") ? notice(s, { kind: "reproving", code: e.code }) : s),
	handoff: (s) => (at(s, "prepared", "sending") ? { ...s, step: "submitted", phase: "waiting" } : s),
	sent: (s, e) =>
		at(s, "submitted", "waiting")
			? { ...s, l1TxHash: e.txHash, batch: s.batch?.running ? { ...s.batch, l1TxHash: e.txHash } : s.batch }
			: s,
	declined: (s) =>
		at(s, "prepared", "sending") || at(s, "submitted", "waiting")
			? notice({ ...s, step: "preparing", phase: "idle", attempt: null, binding: null }, { kind: "declined" })
			: s,
	record: (s, e) => (s.step === "claimed" ? s : fromRecord(s, e.record)),
	claimable: (s) => (at(s, "mined", "waiting") || at(s, "submitted", "waiting") ? { ...s, step: "claimable", phase: "ready" } : s),
	claiming: (s) =>
		at(s, "claimable", "ready") || failedWith(s, "claim") ? { ...s, step: "claiming", phase: "sending", failure: null } : s,
	"claim-declined": (s) =>
		at(s, "claiming", "sending") ? notice({ ...s, step: "claimable", phase: "ready" }, { kind: "claim-declined" }) : s,
	// From `claimable`, or a wait on its message: a record reopened while its claim is still out, whatever the chain shows yet.
	"claim-pending": (s, e) =>
		at(s, "claiming", "sending") || at(s, "claimable", "ready") || at(s, "mined", "waiting") || at(s, "submitted", "waiting")
			? { ...s, step: "claiming", phase: "pending", claimTx: e.txHash }
			: s,
	claimed: (s) => (at(s, "claiming", "sending", "pending") ? { ...s, step: "claimed", phase: "done" } : s),
	failed: (s, e) => (s.step === "claimed" ? s : { ...s, step: { error: e.failure.code }, phase: "failed", failure: e.failure }),
	reset: () => initialBridge,
	batch: (s, e) => startBatch(s, e.attempts),
	"read-back": (s, e) =>
		s === initialBridge && e.picks.length > 0
			? { ...s, batch: { picks: e.picks, recipient: e.recipient, proved: 0, of: 0, l1TxHash: null, running: false, readBack: true } }
			: s,
	"batch-proved": (s) =>
		s.batch?.running && at(s, "preparing", "proving") ? { ...s, batch: { ...s.batch, proved: s.batch.proved + 1 } } : s,
	"batch-settled": (s, e) => settleBatch(s, e.picks),
	picks: (s, e) => {
		if (!s.batch) return s
		if (e.pressed) return pressedPicks(s, s.batch, e.picks)
		const next = patchPicks(s, s.batch, e.picks)
		return e.notice ? notice(next, e.notice) : next
	},
}

export function bridgeReducer(s: BridgeMachine, e: BridgeEvent): BridgeMachine {
	const handle = HANDLERS[e.type] as (s: BridgeMachine, e: BridgeEvent) => BridgeMachine
	const next = handle(s, e)
	return next.warming && next.phase !== "preflight" ? { ...next, warming: false } : next
}

type ListedBridge = Pick<BridgeRecordView, "id" | "receipt">

/**
 * Whether the single screen still follows its record: one whose own step is no error, on a screen not stopped, or
 * stopped at its claim, which Claim again picks up. Any other stop has let go of it, and only a fresh follow reads
 * it. An error record stops its screen (`fromRecord`), but a Prove again's check keeps it until Submit clears it.
 */
const follows = (m: BridgeMachine): boolean =>
	m.record !== null && !isError(m.record.step) && (!isError(m.step) || m.failure?.during === "claiming")

/**
 * Whether the screen shows the listed bridge `r` already, under the row's receipt: as the record it follows
 * (`follows`), or as a batch pick that proves it (`provesBridge`); one still unconfirmed there would hide that it
 * has bridged since.
 */
export const showsBridge = (m: BridgeMachine, r: ListedBridge): boolean =>
	(follows(m) && sameRecord(m.record, r)) || m.batch?.picks.some((p) => provesBridge(p) && sameRecord(p.record, r)) === true

/**
 * The bridge the screen holds verified for the note whose records go by `id`, or `null`: the single screen's record,
 * its step no error, or a batch pick that proves it (`provesBridge`). While it stands the note has bridged, so
 * nothing read of the note alone (an unconfirmed pool row, say) offers to send it again.
 */
export function verifiedOf(m: BridgeMachine, id: string): BridgeRecordView | null {
	if (m.record !== null && m.record.id === id && !isError(m.record.step)) return m.record
	return m.batch?.picks.find((p): p is BridgedPick => provesBridge(p) && p.record.id === id)?.record ?? null
}

/** Whether the batch screen holds every one of `rows` as a pick that proves it, each under its receipt. */
export const holdsBridges = (m: BridgeMachine, rows: readonly ListedBridge[]): boolean => {
	const shown = m.batch?.picks.filter(provesBridge) ?? []
	return rows.every((r) => shown.some((p) => sameRecord(p.record, r)))
}
