/**
 * Runs a bridge against a `Session` and reports through `dispatch`: one note's, or several notes' in
 * one Ethereum transaction. Proving waits two frames so the pause message paints, then gives up after
 * 60 s on the injected timer, because a failing prover can hang without an error; each proof of a batch
 * gets its own 60 s. A preflight is re-run at Submit once it is 9 minutes old, since bridge-core keeps
 * one for 10, and again after a batch's last proof.
 */
import { type BridgePick, bridgeableMax, type Left, type SelectionInput, selectBridgeNotes } from "@pp/bridge-core/batch"
import { type Address, type Hash, type Hex, isAddressEqual } from "viem"
import type { AztecAddress, BridgeRecordView, PoolNoteView } from "./stack-types"
import type { Refusal } from "./actions"
import type { BatchPick, BatchRun, BridgedPick, BridgeEvent, Drift, Failure, PickPatch } from "./bridge-machine"
import { offerFor, RESUBMITS, readyChunk } from "./bridge-machine"
import { claimsPerTx } from "./chunks"
import { BridgeFailure, claimedOf, codeOf, isUserRejection, isWalletRefusal, NothingSent, type UiCode } from "./errors"
import { parseAztecAddress } from "./parse"
import { type ClaimMap, claimMap, readsClaimable, readsUnclaimed, sameClaim, shows } from "./receipt"
import type {
	Attempt,
	BatchOutcome,
	BatchPort,
	ClaimChecked,
	ClaimHooks,
	Deployment,
	Proved,
	Sent,
	Session,
	SubmitHooks,
	Timer,
} from "./ports"
import { checkAttempt, type Found, isPrior, isUnread, type PriorKind, priorAttempt, settlesMined } from "./reconcile"
import { busyCode, type SendLock } from "./send-lock"

/**
 * The prover hangs without an error on some internal failures. A proof that starts with the proving files not loaded yet
 * loads them too, and that counts against the 60 s: about 12 MB compressed, more than a link below about 0.2 MB/s moves
 * in that time.
 */
export const PROVE_DEADLINE_MS = 60_000
/** bridge-core keeps a preflight for 10 minutes; re-running at 9 leaves room for proving. */
export const PREFLIGHT_FRESH_MS = 9 * 60_000

/** The live wallet context the app keeps current from wallet events; read synchronously at each check. */
export interface LiveContext {
	/** The owner whose session is open; `null` once it closes. */
	readonly owner: Address | null
	/** The account a bridge sends from: the wallet's selection, or the local demo's dev account. */
	readonly account: Address | null
	/** The Ethereum wallet's own selection, which the demo's dev account never stands in for. */
	readonly selected: Address | null
	/** The page's choice of the local demo's dev account as the sender, which signing out or a wallet switch clears. */
	readonly demo: boolean
	readonly chainId: number | null
	readonly deployment: string
	/** The Aztec connection's epoch; `null` when disconnected. */
	readonly epoch: number | null
	readonly aztecAccounts: readonly AztecAddress[]
}

export class ContextChanged extends Error {
	constructor() {
		super("the wallet context changed")
		this.name = "ContextChanged"
	}
}

class ProveTimeout extends Error {}

const same = (a: Address | null, b: Address) => a !== null && isAddressEqual(a, b)

const sameOrNone = (a: Address | null, b: Address | null) => (a === null || b === null ? a === b : isAddressEqual(a, b))

/**
 * The Ethereum side a frozen screen shows, which a send from that screen must still find. No epoch:
 * no screen shows it, and every wallet event bumps it.
 */
export interface ShownContext {
	readonly owner: Address | null
	readonly account: Address | null
	readonly demo: boolean
	readonly chainId: number | null
	readonly deployment: string
}

export const shownOf = (ctx: LiveContext): ShownContext => ({
	owner: ctx.owner,
	account: ctx.account,
	demo: ctx.demo,
	chainId: ctx.chainId,
	deployment: ctx.deployment,
})

const holds = (shown: ShownContext, ctx: LiveContext): boolean =>
	sameOrNone(shown.owner, ctx.owner) &&
	sameOrNone(shown.account, ctx.account) &&
	shown.demo === ctx.demo &&
	shown.chainId === ctx.chainId &&
	shown.deployment === ctx.deployment

/** Whether the wallets stand as `at` caught them, in every field an attempt freezes or a send checks. */
const sameContext = (at: LiveContext, ctx: LiveContext): boolean => holds(shownOf(at), ctx) && at.epoch === ctx.epoch

/** Whether `a` still describes the wallets as they are. */
export function isCurrent(a: Attempt, ctx: LiveContext): boolean {
	return (
		same(ctx.owner, a.owner) &&
		same(ctx.account, a.sender) &&
		ctx.demo === a.demo &&
		ctx.chainId === a.chainId &&
		ctx.deployment === a.deployment &&
		ctx.epoch === a.epoch &&
		ctx.aztecAccounts.includes(a.recipient)
	)
}

export function assertCurrent(a: Attempt, ctx: LiveContext): void {
	if (!isCurrent(a, ctx)) throw new ContextChanged()
}

/**
 * A run the page replaced (another bridge opened, a sign-out) is stopped like a changed context, and
 * so is one whose claim grant was withdrawn or whose Aztec wallet left: the bridged funds could not be
 * claimed from this page.
 */
function assertLive(st: State, a: Attempt, signal: AbortSignal): void {
	if (signal.aborted || st.deps.claimRefusal() !== null) throw new ContextChanged()
	assertCurrent(a, st.deps.context())
}

/**
 * Why a run stopped on the page's own checks before its handoff, or `null`. A wallet that left is a
 * changed context, as its attempt's epoch is gone; only a connected wallet's grant refuses.
 */
function stoppedBefore(st: State, current: boolean): "NOT_GRANTED" | "CONTEXT_CHANGED" | null {
	const refused = st.deps.claimRefusal()
	if (refused === "AZTEC_NOT_CONNECTED") return "CONTEXT_CHANGED"
	if (refused !== null) return "NOT_GRANTED"
	return current ? null : "CONTEXT_CHANGED"
}

/**
 * A claim is bound to the context as it stands when the claim starts (after a reload, the current
 * connection), and must still hold right before the Aztec wallet is asked to send.
 */
interface ClaimContext {
	owner: Address
	selected: Address | null
	chainId: number
	deployment: string
	epoch: number
	recipient: AztecAddress
}

const claimCurrent = (c: ClaimContext, ctx: LiveContext) =>
	same(ctx.owner, c.owner) &&
	(c.selected === null ? ctx.selected === null : same(ctx.selected, c.selected)) &&
	ctx.chainId === c.chainId &&
	ctx.deployment === c.deployment &&
	ctx.epoch === c.epoch &&
	ctx.aztecAccounts.includes(c.recipient)

/**
 * The wallet requests a page still has out, shared by every driver it creates. Signing out closes a
 * session but cannot recall a request its wallet already holds, so the next session's driver must
 * still see it. Memory only: a reload starts empty, and the journal and the chain answer from there.
 */
export interface Outstanding {
	/** Notes with a Submit under way; each leaves when its Submit settles. */
	readonly sends: Set<bigint>
	/** Bridges with a claim under way, or one the chain dropped or never answered, with its hash when known, by claim (`ClaimMap`). */
	readonly claims: ClaimMap<Hex | null>
	/** A claim of several records under way: the next is built only once it settles, since note delivery is ordered across transactions. */
	readonly chunk: { running: boolean }
	/** The page's one Aztec send, shared with its token sends: a claim holds it from its refusal checks to its outcome. */
	readonly lock: SendLock
	/** Notes whose transaction went through here, its result unread, by owner: only that owner's sessions see them. */
	readonly mined: Map<string, Map<bigint, Hash | undefined>>
}

export const createOutstanding = (lock: SendLock): Outstanding => ({
	sends: new Set(),
	claims: claimMap(),
	chunk: { running: false },
	lock,
	mined: new Map(),
})

/** `owner`'s notes gone through on this page, the same map for each of its sessions. */
function minedOf(o: Outstanding, owner: Address): Map<bigint, Hash | undefined> {
	const key = owner.toLowerCase()
	const held = o.mined.get(key) ?? new Map<bigint, Hash | undefined>()
	o.mined.set(key, held)
	return held
}

export interface DriverDeps {
	outstanding: Outstanding
	session: Session
	/** `claimS1`: the deployment's claims publish an S1, so one transaction carries one claim fewer (`claimsPerTx`). */
	deployment: Pick<Deployment, "id" | "chainId" | "claimS1">
	timer: Timer
	/** Resolves after the next paint. */
	frame(): Promise<void>
	context(): LiveContext
	/** Why the claim cannot be dispatched (no Aztec wallet, or a grant that leaves it out), or `null`. */
	claimRefusal(): Refusal | null
	/**
	 * Why a claim into `recipient` waits for the page's other Aztec sends, read now (`useTx`'s
	 * `claimBlocked`): the lock, a send from it that may still land, or the finality wait.
	 */
	sendRefusal(recipient: AztecAddress): UiCode | null
}

export interface SubmitInput {
	note: PoolNoteView
	amount: bigint
	/** As typed or as the connection lists it; parsed here. */
	recipient: string
}

/**
 * Check again's subject: a note, with the verified bridge the screen shows for it if any, or that bridge alone when
 * no note is on screen. `recipient` is the attempt's, for `recover` once the journal holds no record of the note.
 * A verified bridge moves only on a reading that proves its fate (`provesFate`); otherwise nothing of the reading is
 * remembered, and the bridge is waited on again only once the reads show it unclaimed (`standing`).
 */
export type CheckInput =
	| { note: PoolNoteView; recipient: string; shown?: BridgeRecordView }
	| { note: null; recipient: string; shown: BridgeRecordView }

/** The main form's bridge: an amount, from whichever notes the selection picks. */
export interface BatchInput {
	amount: bigint
	/** As typed or as the connection lists it; parsed here. */
	recipient: string
	/**
	 * The picks the form showed before Submit. When given, a live selection that differs is refused
	 * before any note is held, so no linkage goes out that the form did not disclose.
	 */
	shown?: readonly BridgePick[]
}

/** The most one bridge can carry now, and the notes no amount picks, by the rule `submitBatch` picks with. */
export interface Bridgeable {
	max: bigint
	/** Never `over-batch`: whether a note past the cap goes depends on the amount, as the last pick may be any note. */
	left: readonly Left[]
	/** The deployment's most notes per bridge: 1 while batches are off. */
	maxBatch: number
	/** What the figure was computed from, for the form to preview the selection by the same rule. */
	input: SelectionInput
}

/** Whether approval alone stands between the notes and a bridge: none usable, some left out, each waiting on it. */
export const awaitsApproval = (f: Bridgeable): boolean => f.max === 0n && f.left.length > 0 && f.left.every((l) => l.why === "not-approved")

export type Dispatch = (e: BridgeEvent) => void

interface Flags {
	acceptUncertain?: true
	/** The earlier attempt a Send again repeats (`Failure.intent`), which its stop, put back, still names. */
	intent?: Failure["intent"]
	/** What the frozen screen sending this shows; a send whose wallets moved off it is refused before any hold. */
	shown?: ShownContext
}

interface Binding {
	recipient: AztecAddress
	epoch: number
	at: number
	consumed: boolean
}

/** One driver's memory: the run counter, the preflight binding and which notes may send. */
interface State {
	deps: DriverDeps
	seq: number
	/** Bumped by every Check again, so an older reading of the note never replaces its answer. */
	looks: number
	/** The same for a batch pick's Check again, by note: only a note's latest reading places it. */
	pickLooks: Map<bigint, number>
	binding: Binding | null
	active: Set<bigint>
	/** Notes with a transaction pending at the RPC, from the session's answer or the last reconciliation. */
	inFlight: ReadonlySet<bigint>
	/**
	 * Notes whose transaction went through here, its result unread, with its hash when known: `Outstanding`'s
	 * map for this session's owner. A reconciliation that leaves one out holds it still: only a reading that
	 * shows what became of it lets it go.
	 */
	mined: Map<bigint, Hash | undefined>
	/**
	 * Notes the last reconciliation found unconfirmed or still sending. A batch never picks them; a single
	 * Submit asks the journal instead, so its explicit retry stays open.
	 */
	unsettled: ReadonlySet<bigint>
	/** Notes spent outside this bridge: they never send again from this page. */
	closed: Map<bigint, UiCode>
	claims: ClaimMap<Hex | null>
	chunk: { running: boolean }
	lock: SendLock
	/**
	 * The signal of the batch send under way, from a main Submit's first read or a Send the rest to its
	 * settle. One goes at a time, and never beside a claim chunk; a replaced one, its signal aborted, can
	 * no longer reach the wallet, so it holds nothing.
	 */
	batchRun: AbortSignal | null
}

const batchRunning = (st: State): boolean => st.batchRun !== null && !st.batchRun.aborted

/** Runs `send` as the driver's batch send; the caller has refused while another is under way. */
async function asBatchRun<T>(st: State, signal: AbortSignal, send: () => Promise<T>): Promise<T> {
	st.batchRun = signal
	try {
		return await send()
	} finally {
		if (st.batchRun === signal) st.batchRun = null
	}
}

/** Why the Ethereum side, as a screen shows it or as it stands, cannot send to this deployment. */
function walletRefusal(c: Pick<ShownContext, "owner" | "account" | "chainId">, chainId: number): UiCode | null {
	if (c.owner === null) return "SESSION_CLOSED"
	if (c.account === null) return "NO_SENDER"
	if (c.chainId !== chainId) return "CHAIN_MISMATCH"
	if (isAddressEqual(c.account, c.owner)) return "SENDER_IS_OWNER"
	return null
}

/** Whether a screen's context is one the page sends from; one it refused binds no later send to it. */
export const sendsFrom = (shown: ShownContext, chainId: number): boolean => walletRefusal(shown, chainId) === null

/** Why a send from this context to `rawRecipient` must not start, or `null`. */
function contextRefusal(rawRecipient: string, ctx: LiveContext, chainId: number): UiCode | null {
	const refused = walletRefusal(ctx, chainId)
	if (refused !== null) return refused
	const recipient = parseAztecAddress(rawRecipient)
	if (recipient === null) return "RECIPIENT_INVALID"
	if (ctx.epoch === null || !ctx.aztecAccounts.includes(recipient)) return "RECIPIENT_NOT_IN_WALLET"
	return null
}

/** Why Submit must not start, or `null`. Each refusal happens before any call into the session. */
function submitRefusal(input: SubmitInput, ctx: LiveContext, chainId: number): UiCode | null {
	const refused = contextRefusal(input.recipient, ctx, chainId)
	if (refused !== null) return refused
	if (input.note.status !== "approved" || input.note.value === 0n) return "NOTE_NOT_BRIDGEABLE"
	if (input.amount <= 0n || input.amount > input.note.value) return "AMOUNT_INVALID"
	return null
}

const failure = (code: UiCode, during: Failure["during"], extra: Partial<Failure> = {}): BridgeEvent => ({
	type: "failed",
	failure: { code, during, offer: offerFor(code, during), ...extra },
})

const intentOf = (x: { amount: bigint; recipient: AztecAddress }): Partial<Failure> => ({
	intent: { amount: x.amount, recipient: x.recipient },
})

/**
 * A verified bridge's read-only stop: at its record's own stage, since one read submitted was not read mined, and
 * offering only Check again, which `offerFor` alone would not at `submitted`. The bridge went out, so its stop says so,
 * unless it is a submitted record with no hash, which does not show that: its stop says it may be, as `follow`'s does.
 */
function bridgeStop(code: UiCode, shown: BridgeRecordView): BridgeEvent {
	if (shown.step === "submitted" && !shown.l1TxHash) return failure("UNCERTAIN", "submitted", { offer: "check" })
	return failure(code, shown.step === "submitted" ? "submitted" : "mined", { offer: "check", afterSend: true })
}

const fresh = (st: State, a: Attempt) =>
	st.binding !== null &&
	!st.binding.consumed &&
	st.binding.recipient === a.recipient &&
	st.binding.epoch === a.epoch &&
	st.deps.timer.now() - st.binding.at <= PREFLIGHT_FRESH_MS

/**
 * The session's preflight, and the time its binding ages from: before the call, since bridge-core's 10 minutes start
 * at its answer and the session still registers the token after it, so the entry never looks younger than it is.
 */
async function preflightAt(st: State, recipient: AztecAddress, epoch: number): Promise<number> {
	st.binding = null
	const at = st.deps.timer.now()
	await st.deps.session.preflight(recipient, epoch)
	return at
}

/**
 * A run stopped while it waits leaves the binding to the run after it, which may already have set its own, and one
 * stopped before its warm-up never starts it.
 */
async function runPreflight(
	st: State,
	recipient: AztecAddress,
	epoch: number,
	dispatch: Dispatch,
	warm: boolean,
	signal: AbortSignal,
): Promise<void> {
	st.binding = null
	dispatch({ type: "preflight" })
	// A slow warm-up must not make the entry look younger either.
	const at = await preflightAt(st, recipient, epoch)
	if (signal.aborted) return
	if (warm) {
		dispatch({ type: "warming" })
		await st.deps.session.warmUp()
		if (signal.aborted) return
	}
	st.binding = { recipient, epoch, at, consumed: false }
	dispatch({ type: "preflighted", binding: { recipient, epoch, at } })
}

async function preflight(st: State, rawRecipient: string, dispatch: Dispatch, signal: AbortSignal): Promise<void> {
	const ctx = st.deps.context()
	const recipient = parseAztecAddress(rawRecipient)
	if (recipient === null) return dispatch({ type: "refused", code: "RECIPIENT_INVALID" })
	if (ctx.epoch === null || !ctx.aztecAccounts.includes(recipient)) return dispatch({ type: "refused", code: "RECIPIENT_NOT_IN_WALLET" })
	const epoch = ctx.epoch
	try {
		await runPreflight(st, recipient, epoch, ownScreen(dispatch, signal), true, signal)
	} catch (err) {
		if (signal.aborted) return
		// The preflight and the warm-up only read and simulate: an uncoded failure still sent nothing.
		const code = codeOf(err) ?? "NOT_SENT"
		// They run before an amount is chosen, so there is no attempt to submit again: the retry starts the form over.
		return dispatch(failure(code, "preparing", RESUBMITS.has(offerFor(code, "preparing")) ? { offer: "prepare-again" } : {}))
	}
	const now = st.deps.context()
	if (!signal.aborted && (now.epoch !== epoch || !now.aztecAccounts.includes(recipient))) {
		st.binding = null
		dispatch(failure("CONTEXT_CHANGED", "preparing"))
	}
}

async function proveWithDeadline(st: State, a: Attempt, signal: AbortSignal): Promise<Proved> {
	const { session, timer } = st.deps
	const stop = new AbortController()
	const deadline = timer.sleep(PROVE_DEADLINE_MS, stop.signal).then((elapsed) => {
		if (elapsed) throw new ProveTimeout()
		return new Promise<never>(() => {})
	})
	// An aborted run cancels its proof too: a hung one would otherwise hold the note and the prover.
	const cancel = () => session.cancelProve()
	signal.addEventListener("abort", cancel, { once: true })
	try {
		return await Promise.race([session.prove(a), deadline])
	} catch (err) {
		if (err instanceof ProveTimeout) session.cancelProve()
		throw err
	} finally {
		signal.removeEventListener("abort", cancel)
		stop.abort()
	}
}

/** The public fields a coded failure carries onto the screen. */
function extraOf(err: unknown): Partial<Failure> {
	const e = (typeof err === "object" && err !== null ? err : {}) as { stale?: Failure["stale"]; l1TxHash?: Failure["l1TxHash"] }
	return { ...(e.stale !== undefined ? { stale: e.stale } : {}), ...(e.l1TxHash ? { l1TxHash: e.l1TxHash } : {}) }
}

const CLOSES: ReadonlySet<UiCode> = new Set(["CONSUMED_ELSEWHERE"])

/**
 * Remembers what a code means for the note's next Submit; `null` for a batch's code, which names no one note.
 * `l1TxHash`: the transaction a `MINED_UNREAD` went through with, when known.
 */
function remember(st: State, code: UiCode, note: bigint | null, l1TxHash?: Hash): void {
	// A transaction that went through holds its note for every session of its owner, until a reading shows its fate.
	if (code === "MINED_UNREAD" && note !== null) st.mined.set(note, l1TxHash ?? st.mined.get(note))
	if (code === "IN_FLIGHT" && note !== null) st.inFlight = new Set([...st.inFlight, note])
	if (CLOSES.has(code) && note !== null) st.closed.set(note, code)
	// The sponsor's balance is read again by the next preflight, not proved against again on a binding that predates it.
	if (code === "PREFLIGHT_REQUIRED" || code === "SPONSOR_SHORT") st.binding = null
}

/**
 * The notes no send may take: pending at the RPC, by the last reading or this session, or gone through on
 * this page, which every session of its owner reads from `Outstanding` before any reading.
 */
const heldNotes = (st: State): ReadonlySet<bigint> => new Set([...st.inFlight, ...st.mined.keys()])

/** Why a held note refuses a send, or `null` when it is not held. */
const holdOf = (st: State, n: bigint): UiCode | null => (!heldNotes(st).has(n) ? null : st.mined.has(n) ? "MINED_UNREAD" : "IN_FLIGHT")

/** Where a run is: the step a failure stops, and whether the wallet has been asked to send. */
interface RunState {
	during: Failure["during"]
	handedOff: boolean
	/** The preflight this run hands to bridge-core, which consumes it before asking the wallet. */
	binding: Binding | null
}

/** What a failed Submit means; nothing here resends. */
function outcome(st: State, err: unknown, a: Attempt, run: RunState, note: bigint | null = a.note): BridgeEvent {
	const { during, handedOff } = run
	if (err instanceof ProveTimeout) return failure("PROVE_TIMEOUT", "preparing")
	const stopped = handedOff ? null : stoppedBefore(st, isCurrent(a, st.deps.context()))
	if (stopped !== null) return failure(stopped, during)
	if (handedOff && isWalletRefusal(err)) return { type: "declined" }
	// Past the handoff, an error without a code may hide a sent transaction with no hash: UNCERTAIN.
	const code = codeOf(err) ?? (handedOff ? "UNCERTAIN" : during === "preparing" ? "PROVE_FAILED" : "RPC_FAILED")
	const extra = extraOf(err)
	remember(st, code, note, extra.l1TxHash)
	// Past the handoff, this run's own attempt is what may be out, and what a Send again repeats.
	const own = code === "UNCERTAIN" && handedOff ? intentOf(a) : {}
	return failure(code, code === "REVERTED" ? "submitted" : during, { ...extra, ...own })
}

function freeze(st: State, input: { note: bigint; amount: bigint; recipient: string }, ctx: LiveContext): Attempt {
	return Object.freeze({
		seq: ++st.seq,
		owner: ctx.owner as Address,
		sender: ctx.account as Address,
		demo: ctx.demo,
		recipient: parseAztecAddress(input.recipient) as AztecAddress,
		deployment: st.deps.deployment.id,
		chainId: st.deps.deployment.chainId,
		epoch: ctx.epoch as number,
		note: input.note,
		amount: input.amount,
	})
}

function sendHooks(st: State, a: Attempt, emit: Dispatch, signal: AbortSignal, run: RunState): SubmitHooks {
	return {
		reproving: (code) => emit({ type: "reproving", code }),
		sent: (txHash) => emit({ type: "sent", txHash }),
		// Aborting stops a wallet request only before it starts; one already issued still needs its
		// outcome remembered, so the caller's catch runs `outcome` for an aborted run too.
		handoff: () => {
			// bridge-core consumed the preflight before asking, so a refused handoff spends it too.
			if (run.binding) run.binding.consumed = true
			// The guard runs this again only after the wallet answered that it lacks the method (-32601 or -32004), viem's
			// retry: a refused second call hands nothing off, and the first, which the wallet did not take, sent nothing either.
			run.handedOff = false
			run.during = "prepared"
			assertLive(st, a, signal)
			run.handedOff = true
			run.during = "submitted"
			emit({ type: "handoff" })
		},
	}
}

/** A replaced run keeps going in the background but never touches the screen it no longer owns. */
const ownScreen =
	(dispatch: Dispatch, signal: AbortSignal): Dispatch =>
	(e) => {
		if (!signal.aborted) dispatch(e)
	}

const refusalEvent = (code: UiCode | null): BridgeEvent | null => (code === null ? null : { type: "refused", code })

/**
 * The refusal of a frozen send whose wallets moved off what its screen shows, or `null`. It names what
 * moved of that screen's account, owner and network, for the person to switch back to.
 */
function drifted(st: State, shown: ShownContext | undefined): BridgeEvent | null {
	if (!shown) return null
	const ctx = st.deps.context()
	if (holds(shown, ctx)) return null
	const drift: Drift = {
		...(sameOrNone(shown.account, ctx.account) ? {} : { account: shown.account }),
		...(shown.owner !== null && !sameOrNone(shown.owner, ctx.owner) ? { owner: shown.owner } : {}),
		...(shown.chainId !== null && shown.chainId !== ctx.chainId ? { chainId: shown.chainId } : {}),
	}
	return { type: "refused", code: "CONTEXT_CHANGED", drift }
}

/** Nothing here answers for an uncertain note from memory: its journal and the chain decide, in `priorOutcome` and `Session.submit`. */
function refusalOf(st: State, input: SubmitInput, ctx: LiveContext): UiCode | null {
	const n = input.note.commitment
	const closed = st.closed.get(n)
	if (closed !== undefined) return closed
	const held = holdOf(st, n)
	if (held !== null) return held
	// As for Send the rest: a claim chunk's answer belongs to the screen this run would replace.
	if (st.chunk.running) return "IN_FLIGHT"
	return st.deps.claimRefusal() ?? submitRefusal(input, ctx, st.deps.deployment.chainId)
}

const PRIOR_CODES: Record<Exclude<PriorKind, "bridge">, UiCode> = {
	"in-flight": "IN_FLIGHT",
	uncertain: "UNCERTAIN",
	consumed: "CONSUMED_ELSEWHERE",
	"note-unread": "NOTE_UNREAD",
}

/** Holds a note whose transaction went through, its result unread, as one still pending is held. */
const holdMined = (st: State, note: bigint, l1TxHash: Hash | undefined) => remember(st, "MINED_UNREAD", note, l1TxHash)

/** Lets that note go again once a reading shows what became of its transaction. */
const releaseMined = (st: State, note: bigint) => {
	st.mined.delete(note)
	st.inFlight = new Set([...st.inFlight].filter((n) => n !== note))
}

const reverted = (r: BridgeRecordView) => typeof r.step === "object" && r.step.error === "REVERTED"

/**
 * A closed record that reverted speaks for its note only while the same reading shows it unspent: spent, the note went
 * elsewhere since and nothing may resend it; neither way, its state is not known yet.
 */
function revertRead(found: Found): Found {
	if (found.kind !== "closed" || !reverted(found.record)) return found
	switch (found.reading) {
		case "unspent":
			return found
		case "spent":
			return { kind: "consumed" }
		case "neither": {
			return { kind: "note-unread", record: found.record }
		}
	}
}

/** What the journal and the chain show for a note, on screen: a record as it stands, or why nothing may send. */
function foundEvent(st: State, read: Found, note: bigint): BridgeEvent {
	const found = revertRead(read)
	if (found.kind === "closed" && isUnread(found.record)) holdMined(st, note, found.record.l1TxHash)
	if (found.kind === "bridge" || found.kind === "closed") return { type: "record", record: found.record }
	const code = PRIOR_CODES[found.kind]
	remember(st, code, note)
	const earlier = code === "UNCERTAIN" ? recordOf(found) : undefined
	return failure(code, "preparing", earlier ? intentOf(earlier) : {})
}

/** Without the override, the note's open attempt answers a Submit first. `null`: none is open, so prove and send. */
async function priorOutcome(st: State, a: Attempt): Promise<BridgeEvent | null> {
	try {
		const prior = await priorAttempt(st.deps.session, a.note)
		return prior === null ? null : foundEvent(st, prior, a.note)
	} catch (err) {
		return failure(codeOf(err) ?? "RPC_FAILED", "preparing")
	}
}

/** bridge-core's answers about the note's earlier attempt rather than this run: they stay the stop. Before the handoff, `MINED_UNREAD` names an earlier success. */
const ABOUT_EARLIER: ReadonlySet<UiCode> = new Set(["UNCERTAIN", "IN_FLIGHT", "CONSUMED_ELSEWHERE", "MINED_UNREAD"])

/**
 * Puts a stop on screen, and says whether Check again's reading follows. A Send again stopped before its handoff, on a
 * screen it still owns, for a reason of its own run, puts back the stop it was pressed from, the failure as its latest
 * notice. An `UNCERTAIN` before the handoff is bridge-core's own journal check meeting an earlier attempt, which the
 * reading names; until one does, it offers Check again alone, as a Send again would send what that check refused, and
 * keeps the attempt a Send again was pressed with only for Check again's account and the amounts. Any other stop shows
 * as it is.
 */
function showStop(flags: Flags, run: RunState, signal: AbortSignal, stopped: BridgeEvent, emit: Dispatch): boolean {
	const before = !run.handedOff && !signal.aborted
	const unnamed = before && stopped.type === "failed" && stopped.failure.code === "UNCERTAIN"
	if (stopped.type !== "failed" || !before || !flags.acceptUncertain || ABOUT_EARLIER.has(stopped.failure.code)) {
		const pressed = flags.intent ? { intent: flags.intent } : {}
		emit(unnamed ? { ...stopped, failure: { ...stopped.failure, offer: "check", ...pressed } } : stopped)
		return unnamed
	}
	emit({ type: "refused", code: stopped.failure.code })
	emit(failure("UNCERTAIN", "preparing", flags.intent ? { intent: flags.intent } : {}))
	return true
}

/**
 * After a stop before the handoff that sent nothing (a Send again's own, or bridge-core's own journal check on any
 * send): Check again's reading of the note, taken once the note is free and dropped as Check again's is once a Submit
 * has started or the screen was replaced. A failed read leaves the stop as it was shown.
 */
async function reread(st: State, a: Attempt, emit: Dispatch, signal: AbortSignal): Promise<BridgeRecordView | null> {
	const { seq, looks } = st
	try {
		const found = await checkAttempt(st.deps.session, a.note, a.recipient)
		if (signal.aborted || st.seq !== seq || st.looks !== looks) return null
		const event = foundEvent(st, found, a.note)
		emit(event)
		return event.type === "record" ? event.record : null
	} catch {
		return null
	}
}

/**
 * Check again: what the journal and the chain show for the note, and nothing more. It never proves or
 * sends, whatever it finds; Send again is the one way to send while an attempt may be out. An answer
 * that lands after any Submit has started is dropped before it is remembered or shown, since that
 * Submit owns the note and the screen, and so is one that lands after a later Check again started.
 * A failed read changes no stop: it is pressed on stops after the send too, where a stop of its own would
 * offer a send, so the screen keeps its stop and its actions, the failure as the latest notice. On a verified
 * bridge it is that bridge's read-only stop, as `standing`'s, a failed read as the wait's own (`waitFailure`).
 */
async function check(st: State, input: CheckInput, dispatch: Dispatch, signal: AbortSignal): Promise<BridgeRecordView | null> {
	if (input.note !== null && st.active.has(input.note.commitment)) return null
	const recipient = parseAztecAddress(input.recipient)
	if (recipient === null) {
		dispatch({ type: "refused", code: "RECIPIENT_INVALID" })
		return null
	}
	const looks = ++st.looks
	const seq = st.seq
	const stale = () => signal.aborted || st.seq !== seq || st.looks !== looks
	let event: BridgeEvent | null
	try {
		event = await reading(st, input, recipient, stale)
	} catch (err) {
		if (stale()) return null
		const code = codeOf(err) ?? "RPC_FAILED"
		if (input.shown) event = bridgeStop(waitFailure(err), input.shown)
		else {
			dispatch({ type: "refused", code })
			return null
		}
	}
	if (event === null) return null
	dispatch(event)
	return event.type === "record" ? event.record : null
}

/** Check again's reading of `input` as an event for the screen, or `null` once `stale`. */
async function reading(st: State, input: CheckInput, recipient: AztecAddress, stale: () => boolean): Promise<BridgeEvent | null> {
	const { note, shown } = input
	if (note === null) return standing(st, input.shown, stale)
	const found = await checkAttempt(st.deps.session, note.commitment, recipient)
	if (stale()) return null
	if (!shown || provesFate(shown, found)) return foundEvent(st, found, note.commitment)
	return standing(st, shown, stale, found.kind === "closed" ? found.record : undefined)
}

/**
 * Where a verified bridge stands when no reading proved its fate: its own claim read in the journal (`sameClaim`,
 * to its recipient at its amount) ends it, whatever `recover` answers; reads that show it unclaimed under its receipt
 * (`readsUnclaimed`, as a claim requires) put it back, to be waited on again; anything else, another claim read under
 * its id included, keeps a read-only stop. Its inclusion alone would offer Claim of a message perhaps consumed
 * elsewhere. `seen` is the record an earlier read of this Check again returned: the journal deletes a claimed record
 * on the read that sees it, so only that read can show its claim.
 */
async function standing(st: State, shown: BridgeRecordView, stale: () => boolean, seen?: BridgeRecordView): Promise<BridgeEvent | null> {
	const [read, listed] = await Promise.allSettled([st.deps.session.records(), st.deps.session.recover(shown.recipient)])
	if (stale()) return null
	const views = read.status === "fulfilled" ? read.value : []
	const claimed = [...(seen ? [seen] : []), ...views].filter((v) => v.id === shown.id && v.step === "claimed")
	const own = claimed.find((v) => v.recipient === shown.recipient && v.amount === shown.amount && sameClaim(shown.receipt, v.receipt))
	if (own) return { type: "record", record: own }
	if (read.status === "rejected") throw read.reason
	if (listed.status === "rejected") throw listed.reason
	if (claimed.length > 0 || !readsUnclaimed(views, listed.value, shown)) return bridgeStop("NOT_CLAIMABLE", shown)
	// Back at the stage the reads show: claimable only where the journal or `recover` read it so; `follow` waits on mined.
	const step = readsClaimable([...views, ...listed.value], shown) ? "claimable" : "mined"
	return { type: "record", record: { ...shown, step } }
}

async function prepareAndProve(st: State, a: Attempt, dispatch: Dispatch, signal: AbortSignal): Promise<Proved> {
	const { deps } = st
	// A stopped run must not preflight: that clears the binding a newer run may have set.
	assertLive(st, a, signal)
	if (!fresh(st, a)) await runPreflight(st, a.recipient, a.epoch, dispatch, false, signal)
	assertLive(st, a, signal)
	dispatch({ type: "proving" })
	await deps.frame()
	await deps.frame()
	assertLive(st, a, signal)
	const proved = await proveWithDeadline(st, a, signal)
	assertLive(st, a, signal)
	return proved
}

async function submit(
	st: State,
	input: SubmitInput,
	dispatch: Dispatch,
	signal: AbortSignal,
	flags: Flags,
): Promise<BridgeRecordView | null> {
	const n = input.note.commitment
	if (st.active.has(n)) return null
	const emit = ownScreen(dispatch, signal)
	const ctx = st.deps.context()
	const refusal = drifted(st, flags.shown) ?? refusalEvent(refusalOf(st, input, ctx))
	if (refusal !== null) {
		emit(refusal)
		return null
	}
	st.active.add(n)
	const a = freeze(st, { note: n, amount: input.amount, recipient: input.recipient }, ctx)
	emit({ type: "submit", attempt: a })
	const run: RunState = { during: "preparing", handedOff: false, binding: null }
	const hooks = sendHooks(st, a, emit, signal, run)
	try {
		const prior = flags.acceptUncertain ? null : await priorOutcome(st, a)
		if (prior !== null) {
			emit(prior)
			return prior.type === "record" ? prior.record : null
		}
		const proved = await prepareAndProve(st, a, emit, signal)
		run.during = "prepared"
		run.binding = st.binding
		emit({ type: "proved" })
		const record = await st.deps.session.submit(proved, a, hooks, flags.acceptUncertain ? { acceptUncertain: true } : undefined)
		emit({ type: "record", record })
		return record
	} catch (err) {
		if (!showStop(flags, run, signal, outcome(st, err, a, run), emit)) return null
	} finally {
		st.active.delete(n)
	}
	return reread(st, a, emit, signal)
}

async function follow(st: State, record: BridgeRecordView, dispatch: Dispatch, signal: AbortSignal): Promise<void> {
	// The journal still says claimable while a claim is out; the screen must show it pending, not offer it.
	const claimTx = st.claims.get(record)
	if (claimTx !== undefined) return signal.aborted ? undefined : dispatch({ type: "claim-pending", txHash: claimTx })
	if (record.step !== "mined" && record.step !== "submitted") return
	try {
		await st.deps.session.waitClaimable(record, signal)
		if (!signal.aborted) dispatch({ type: "claimable" })
	} catch (err) {
		if (signal.aborted) return
		// Whatever the cause, its one way on is Check again, a read: the bridge is out, or may be.
		// A submitted record with no hash does not show that its transaction went out: its stop says it may be.
		if (record.step === "submitted" && !record.l1TxHash) return dispatch(failure("UNCERTAIN", "submitted", { offer: "check" }))
		dispatch(failure(waitFailure(err), record.step, { offer: "check", afterSend: true }))
	}
}

/**
 * A read that failed during the wait is the wait's own stop, and so is `NOT_CLAIMABLE`, which there says only that no
 * receipt was found for the record, as while its transaction waits to be mined; any other answer keeps its cause.
 */
function waitFailure(err: unknown): UiCode {
	const code = codeOf(err)
	const unread = code === null || code === "RPC_FAILED" || code === "RPC_INCONSISTENT" || code === "NOT_CLAIMABLE"
	return unread ? "CLAIMABLE_UNREAD" : code
}

function claimRefusal(st: State, record: BridgeRecordView, ctx: LiveContext): UiCode | null {
	const refused = st.deps.claimRefusal()
	if (refused !== null) return refused
	if (ctx.owner === null) return "SESSION_CLOSED"
	if (ctx.chainId !== st.deps.deployment.chainId) return "CHAIN_MISMATCH"
	if (ctx.epoch === null || !ctx.aztecAccounts.includes(record.recipient)) return "RECIPIENT_NOT_IN_WALLET"
	return st.deps.sendRefusal(record.recipient)
}

/** What a claim of `records` from `from` was shown: each one's amount and receipt, in order. */
const checkedOf = (from: AztecAddress, records: readonly BridgeRecordView[]): ClaimChecked => ({
	from,
	amounts: records.map((r) => r.amount),
	receipts: records.map((r) => r.receipt),
})

/** Takes the page's Aztec send for a claim of `record`, or dispatches why it cannot go and returns `null`. */
function startClaim(st: State, record: BridgeRecordView, ctx: LiveContext, dispatch: Dispatch): (() => void) | null {
	const refusal = claimRefusal(st, record, ctx)
	const release = refusal === null ? st.lock.take("claim") : null
	if (release === null) dispatch({ type: "refused", code: refusal ?? busyCode(st.lock.holder() ?? "send") })
	return release
}

function claimOutcome(st: State, err: unknown, c: ClaimContext, handedOff: boolean): BridgeEvent {
	// Past the handoff, only a trusted refusal shape, or a failure the adapter proved sent nothing, is a no; anything
	// else may hide a claim that went out.
	const unsent = err instanceof NothingSent
	if (handedOff && !unsent) return isWalletRefusal(err) ? { type: "claim-declined" } : { type: "claim-pending", txHash: null }
	const cause = unsent ? err.failure : err
	if (isUserRejection(cause)) return { type: "claim-declined" }
	const stopped = stoppedBefore(st, claimCurrent(c, st.deps.context()))
	if (stopped !== null) return failure(stopped, "claiming", { offer: "claim" })
	const code = codeOf(cause) ?? "CLAIM_FAILED"
	return failure(code, "claiming", { offer: "claim" })
}

function sentOutcome(sent: Sent): BridgeEvent {
	if (sent.status === "success") return { type: "claimed" }
	// A claim that may still land keeps its hold, as one the chain dropped.
	if (sent.status === "dropped" || sent.status === "unconfirmed") return { type: "claim-pending", txHash: sent.txHash ?? null }
	return failure("CLAIM_REVERTED", "claiming", sent.reason ? { reason: sent.reason } : {})
}

const claimContext = (st: State, ctx: LiveContext, recipient: AztecAddress): ClaimContext => ({
	owner: ctx.owner as Address,
	selected: ctx.selected,
	chainId: st.deps.deployment.chainId,
	deployment: st.deps.deployment.id,
	epoch: ctx.epoch as number,
	recipient,
})

/**
 * Sends through `send` behind the claim's handoff check and reads what came of it; nothing here resends.
 * `release` frees the page's Aztec send once the send settles, or at once when the run is aborted before
 * the handoff, which then refuses, so nothing can reach the wallet, and the claim ends there.
 */
async function sendClaim(
	st: State,
	c: ClaimContext,
	signal: AbortSignal,
	send: (on: ClaimHooks) => Promise<Sent>,
	release: () => void,
): Promise<BridgeEvent> {
	let handedOff = false
	let stop = () => {}
	// The handoff refuses once aborted, so a send not handed off by then can never reach the wallet:
	// nothing waits on its reads, which may never settle.
	const abandonedBefore = new Promise<never>((_, reject) => {
		stop = () => {
			if (handedOff) return
			release()
			reject(new ContextChanged())
		}
	})
	abandonedBefore.catch(() => {})
	signal.addEventListener("abort", stop, { once: true })
	if (signal.aborted) stop()
	const handoff = () => {
		if (signal.aborted || st.deps.claimRefusal() !== null || !claimCurrent(c, st.deps.context())) throw new ContextChanged()
		handedOff = true
	}
	try {
		return sentOutcome(await Promise.race([send({ epoch: c.epoch, handoff }), abandonedBefore]))
	} catch (err) {
		return claimOutcome(st, err, c, handedOff)
	} finally {
		signal.removeEventListener("abort", stop)
		release()
	}
}

/**
 * A single claim that failed before the wallet. `own`, its own claim read claimed by the check before the payload,
 * ends it whatever the failure names (the context can change meanwhile): that read deleted the claimed record, so no
 * later read shows it. Any other refusal of that check (`NOT_CLAIMABLE` while claiming; past the handoff a failure is
 * pending or declined) is a read-only stop, since Claim again would meet the same reads.
 */
function refusedClaim(event: BridgeEvent, own: boolean): BridgeEvent {
	if (event.type !== "failed") return event
	if (own) return { type: "claimed" }
	if (event.failure.code !== "NOT_CLAIMABLE" || event.failure.during !== "claiming") return event
	return failure("NOT_CLAIMABLE", "mined")
}

async function claim(st: State, record: BridgeRecordView, dispatch: Dispatch, signal: AbortSignal): Promise<void> {
	if (st.claims.has(record)) return
	const ctx = st.deps.context()
	const release = startClaim(st, record, ctx, dispatch)
	if (release === null) return
	let event: BridgeEvent
	const claimed = new Set<string>()
	try {
		const c = claimContext(st, ctx, record.recipient)
		st.claims.set(record, null)
		dispatch({ type: "claiming" })
		const checked = checkedOf(record.recipient, [record])
		event = await sendClaim(st, c, signal, (on) => st.deps.session.claim(record.id, on, checked).catch(noteClaimed(claimed)), release)
	} finally {
		release()
	}
	event = refusedClaim(event, claimed.has(record.id))
	// A pending claim keeps its record blocked: the page never resends it.
	if (event.type === "claim-pending") st.claims.set(record, event.txHash)
	else st.claims.delete(record)
	if (!signal.aborted) dispatch(event)
}

const batchPort = (st: State): BatchPort => {
	const port = st.deps.session.batch
	if (!port) throw new BridgeFailure("BRIDGE_UNAVAILABLE")
	return port
}

/** Every note a batch must not pick: held by a send of this page or by reconciliation, or closed. */
const busyNotes = (st: State): ReadonlySet<bigint> => new Set([...heldNotes(st), ...st.unsettled, ...st.active, ...st.closed.keys()])

/** What a selection reads; its `busy` is taken after these reads, when it runs. */
async function readSelection(st: State): Promise<Omit<SelectionInput, "busy">> {
	const [notes, limits] = await Promise.all([st.deps.session.notes(), batchPort(st).limits()])
	return { notes, asset: limits.asset, maxBatch: limits.maxBatch }
}

async function bridgeable(st: State): Promise<Bridgeable> {
	const input = { ...(await readSelection(st)), busy: busyNotes(st) }
	// An amount of 0 picks nothing and reports every note left out.
	const left = selectBridgeNotes(input, 0n).left.filter((l) => l.why !== "over-batch")
	return { max: bridgeableMax(input), left, maxBatch: input.maxBatch, input }
}

const samePicks = (a: readonly BridgePick[], b: readonly BridgePick[]) =>
	a.length === b.length && a.every((p, i) => p.note === b[i]?.note && p.amount === b[i]?.amount)

const SELECTION_CODES = {
	INVALID_AMOUNT: "AMOUNT_INVALID",
	NOTHING_BRIDGEABLE: "NOTE_NOT_BRIDGEABLE",
	OVER_BRIDGEABLE: "OVER_BRIDGEABLE",
} as const satisfies Record<string, UiCode>

function batchRefusal(st: State, input: BatchInput, ctx: LiveContext): UiCode | null {
	if (!st.deps.session.batch) return "BRIDGE_UNAVAILABLE"
	if (input.amount <= 0n) return "AMOUNT_INVALID"
	return st.deps.claimRefusal() ?? contextRefusal(input.recipient, ctx, st.deps.deployment.chainId)
}

/** A second Submit while one reads or runs is refused before its own reads, which could pick other notes. */
async function submitBatch(st: State, input: BatchInput, dispatch: Dispatch, signal: AbortSignal): Promise<readonly BridgeRecordView[]> {
	if (!batchRunning(st)) return asBatchRun(st, signal, () => pickAndSend(st, input, dispatch, signal))
	ownScreen(dispatch, signal)({ type: "refused", code: "IN_FLIGHT" })
	return []
}

async function pickAndSend(st: State, input: BatchInput, dispatch: Dispatch, signal: AbortSignal): Promise<readonly BridgeRecordView[]> {
	const emit = ownScreen(dispatch, signal)
	const refuse = (code: UiCode) => {
		emit({ type: "refused", code })
		return []
	}
	// The context the form showed at the click, taken before any await, as `submit` freezes it.
	const clicked = st.deps.context()
	const early = batchRefusal(st, input, clicked)
	if (early !== null) return refuse(early)
	let read: Omit<SelectionInput, "busy">
	try {
		read = await readSelection(st)
	} catch (err) {
		emit(failure(codeOf(err) ?? "RPC_FAILED", "preparing"))
		return []
	}
	if (signal.aborted) return []
	// The context and the holds as they are after the reads; nothing awaits from here to the freeze, so
	// the attempt freezes the context the click took.
	if (!sameContext(clicked, st.deps.context())) return refuse("CONTEXT_CHANGED")
	const refused = batchRefusal(st, input, st.deps.context())
	if (refused !== null) return refuse(refused)
	const picks = selectBridgeNotes({ ...read, busy: busyNotes(st) }, input.amount)
	if (!picks.ok) return refuse(SELECTION_CODES[picks.code])
	if (input.shown && !samePicks(input.shown, picks.picks)) return refuse("SELECTION_CHANGED")
	const [one] = picks.picks
	const note = one && picks.picks.length === 1 ? read.notes.find((n) => n.commitment === one.note) : undefined
	if (one && note) {
		const record = await submit(st, { note, amount: one.amount, recipient: input.recipient }, dispatch, signal, {})
		return record ? [record] : []
	}
	return runBatch(st, picks.picks, input.recipient, emit, signal)
}

/** Proves every pick, the deadline restarting at each proof, and renews the preflight if proving outlasted it. */
async function proveAll(st: State, attempts: readonly Attempt[], emit: Dispatch, signal: AbortSignal): Promise<Proved[]> {
	const first = attempts[0] as Attempt
	// A stopped run must not preflight: that replaces the binding and asks the wallet to simulate.
	assertLive(st, first, signal)
	if (!fresh(st, first)) await runPreflight(st, first.recipient, first.epoch, emit, false, signal)
	assertLive(st, first, signal)
	emit({ type: "proving" })
	const proofs: Proved[] = []
	for (const a of attempts) {
		await st.deps.frame()
		await st.deps.frame()
		assertLive(st, a, signal)
		proofs.push(await proveWithDeadline(st, a, signal))
		assertLive(st, a, signal)
		emit({ type: "batch-proved" })
	}
	// Called directly: the reducer drops a preflight's events while proving.
	if (!fresh(st, first)) {
		const at = await preflightAt(st, first.recipient, first.epoch)
		assertLive(st, first, signal)
		st.binding = { recipient: first.recipient, epoch: first.epoch, at, consumed: false }
	}
	return proofs
}

/** One proof left of a batch goes as a single send; a failure is placed from the journal like a batch's. */
async function sendAll(
	st: State,
	proofs: readonly Proved[],
	attempts: readonly Attempt[],
	on: SubmitHooks,
): Promise<readonly BatchOutcome[]> {
	const [a] = attempts
	const [p] = proofs
	if (attempts.length > 1 || !a || !p) return batchPort(st).submit(proofs, attempts, on)
	return [{ note: a.note, outcome: "bridged", record: await st.deps.session.submit(p, a, on) }]
}

const PICK_STATES = { open: "open", uncertain: "unconfirmed", consumed: "closed" } as const

function pickOf(o: BatchOutcome): PickPatch {
	if (o.outcome === "bridged")
		return o.record.step === "claimed"
			? { note: o.note, state: "claimed", record: o.record }
			: { note: o.note, state: "bridged", record: o.record, claim: "waiting" }
	const { note, outcome: kind, ...rest } = o
	return { note, state: PICK_STATES[kind], ...rest }
}

const hashOf = (r: { l1TxHash?: Hash | undefined }) => (r.l1TxHash ? { l1TxHash: r.l1TxHash } : {})

/** A run's outcome for one pick, with what it means for the note's next Submit; one gone through goes by `held`. */
function placeOutcome(st: State, o: BatchOutcome): PickPatch {
	if (o.outcome === "bridged") return pickOf(o)
	if (o.code === "MINED_UNREAD") return held(st, o.note, o.l1TxHash, o.record)
	remember(st, o.code, o.note)
	return pickOf(o)
}

/** A note's last record when none is open: claimed, reverted (the note is free), consumed elsewhere, or not placed. */
function closedPick(record: BridgeRecordView, note: bigint): PickPatch {
	if (record.step === "claimed") return { note, state: "claimed", record }
	const error = typeof record.step === "object" ? record.step.error : null
	if (error === "REVERTED") return { note, state: "open", code: "REVERTED", record }
	if (error === "CONSUMED_ELSEWHERE") return { note, state: "closed", code: "CONSUMED_ELSEWHERE", record }
	return { note, state: "unconfirmed", code: "UNKNOWN", record }
}

/** The one way a pick comes to read gone through, its result unread: Check again only, and its note held. */
function held(st: State, note: bigint, l1TxHash: Hash | undefined, record?: BridgeRecordView): PickPatch {
	holdMined(st, note, l1TxHash)
	return { note, state: "unconfirmed", code: "MINED_UNREAD", ...hashOf({ l1TxHash }), ...(record ? { record } : {}) }
}

/** A pick as the journal and the chain show its note. */
function foundPick(st: State, read: Found, note: bigint): PickPatch {
	const found = revertRead(read)
	if (found.kind === "bridge") return { note, state: "bridged", record: found.record, claim: "waiting" }
	if (found.kind === "closed")
		return isUnread(found.record) ? held(st, note, found.record.l1TxHash, found.record) : closedPick(found.record, note)
	const code = PRIOR_CODES[found.kind]
	remember(st, code, note)
	const record = "record" in found ? found.record : undefined
	const seen = record ? { record, ...hashOf(record) } : {}
	return { note, state: found.kind === "consumed" ? "closed" : "unconfirmed", code, ...seen }
}

/**
 * A pick after a run that threw, from one reading of its note. It is open only when that same reading
 * shows the note unspent: no record at all, or a last record that reverted (`revertRead`), and `code` says why.
 */
function afterThrow(st: State, found: Found, note: bigint, code: UiCode): PickPatch {
	// A code about one note's earlier attempt names no other note, so an open pick gets none.
	const why = ABOUT_EARLIER.has(code) ? {} : { code }
	if (found.kind === "uncertain" && !("record" in found)) return { note, state: "open", ...why }
	const patch = foundPick(st, found, note)
	if (patch.state !== "open") return patch
	// Why it is open is this run's to say: an older record's revert is not, as when the run stopped before its send.
	const { code: _older, ...open } = patch
	return { ...open, ...why }
}

/** The record a reading carries: an open one's (`Prior`), a closed one's, or the bridge's. */
const recordOf = (found: Found | null) => (found && "record" in found ? found.record : undefined)

/**
 * Whether a reading shows what became of a pick held gone through with hash `h`: the note's bridge or claim,
 * or a reverted receipt of `h` (`settlesMined`). Only a closed record or an event is evidence; a
 * transaction the RPC does not show is no proof it left, since a node behind looks the same.
 */
function minedEvidence(found: Found, h: Hash | undefined): boolean {
	return found.kind === "bridge" || (found.kind === "closed" && settlesMined(found.record, h))
}

/**
 * A pick held gone through, its result unread, read again (`found` null: the read failed): with evidence it
 * is placed as Check again places it, with that reading's record, and its note goes free; anything else
 * leaves it held, an unread record's hash adopted by a pick without one.
 */
function minedPick(st: State, pick: Pick<BatchPick, "note" | "l1TxHash" | "record">, found: Found | null): PickPatch {
	if (found && minedEvidence(found, pick.l1TxHash)) {
		releaseMined(st, pick.note)
		return foundPick(st, found, pick.note)
	}
	const seen = recordOf(found)
	return held(st, pick.note, pick.l1TxHash ?? (seen && isUnread(seen) ? seen.l1TxHash : undefined), pick.record)
}

/**
 * Whether a reading proves what became of a bridge verified on screen (a batch pick bridged, or the single screen's
 * record), which only then moves: its bridge, read again (at another receipt, a reorganisation's, it waits on that
 * one); its claim (`sameClaim`: the message it showed, under any transaction); or, for one shown without a receipt,
 * since a revert has no message, a revert while its note reads unspent. Each to its recipient at its amount: a record
 * to another or at another is an earlier attempt's. Nothing else proves it: not a reading with no record or an open one (`recover` or a pool behind look the
 * same as a bridge gone), not `CONSUMED_ELSEWHERE` (a copy of this bridge read without its event), not another
 * transaction read gone through unread, not a claim of another message.
 */
function provesFate(shown: BridgeRecordView, found: Found): boolean {
	if (found.kind !== "bridge" && found.kind !== "closed") return false
	const seen = found.record
	if (seen.recipient !== shown.recipient || seen.amount !== shown.amount) return false
	if (found.kind === "bridge") return true
	if (seen.step === "claimed") return sameClaim(shown.receipt, seen.receipt)
	const reverted = typeof seen.step === "object" && seen.step.error === "REVERTED"
	return reverted && shown.receipt === undefined && found.reading === "unspent"
}

/** A pick read again: one verified bridged moves only on a reading that proves its fate (`provesFate`), else stays bridged and `unread`, for Check again. */
function rereadPick(st: State, pick: BatchPick, found: Found): PickPatch {
	if (pick.code === "MINED_UNREAD") return minedPick(st, pick, found)
	if (pick.state !== "bridged" || !pick.record) return foundPick(st, found, pick.note)
	const verified = pick as BridgedPick
	return provesFate(verified.record, found)
		? foundPick(st, found, pick.note)
		: { note: pick.note, state: "bridged", record: verified.record, claim: "unread" }
}

/**
 * Where each pick stands after a run that threw. A batch's submit throws only while nothing can be out,
 * but a run of one pick goes through `Session.submit`, which also throws once its send may be out
 * (`UNCERTAIN`); a record whose restore failed keeps its hashless attempt; and the note may have bridged
 * another way (a copy of its proof, another device). So each note is read as Check again reads it,
 * `recover` included, and a record still open reads unconfirmed. `mined`: the run was one pick's and ended
 * `MINED_UNREAD`, so that pick went through, with this hash if it carried one, and `minedPick` places it.
 * `sent`: the run reached its handoff.
 */
async function verifyPicks(
	st: State,
	attempts: readonly Attempt[],
	code: UiCode,
	sent: boolean,
	mined?: { l1TxHash?: Hash },
): Promise<PickPatch[]> {
	return Promise.all(
		attempts.map(async ({ note, recipient }): Promise<PickPatch> => {
			const found = await checkAttempt(st.deps.session, note, recipient).catch(() => null)
			if (mined) return minedPick(st, { note, ...hashOf(mined) }, found)
			if (found) return afterThrow(st, found, note, code)
			// The read that would tell failed. Past the handoff this run's own send may be out; before it, the run sent
			// nothing, and what is not known is the note, which only Check again reads.
			return { note, state: "unconfirmed", code: sent ? "UNCERTAIN" : "NOTE_UNREAD" }
		}),
	)
}

/** A run that threw: its stop, then each pick as `verifyPicks` reads it. */
async function afterRun(st: State, err: unknown, attempts: readonly Attempt[], run: RunState, emit: Dispatch, signal: AbortSignal) {
	const first = attempts[0] as Attempt
	const one = attempts.length === 1
	// One pick's run names its note, so a code that holds a note holds that one.
	const event = outcome(st, err, first, run, one ? first.note : null)
	emit(event)
	const code = event.type === "failed" ? event.failure.code : "WALLET_REJECTED"
	const mined = one && event.type === "failed" && code === "MINED_UNREAD" ? event.failure : undefined
	if (!signal.aborted) emit({ type: "batch-settled", picks: await verifyPicks(st, attempts, code, run.handedOff, mined) })
}

/**
 * The run's picks whose note has a record a one-note Submit answers from first (`priorAttempt`), each placed as Check
 * again places it (`foundPick`), the others open; `null` when none has one, or once the run was stopped, before
 * anything is remembered. One journal read, which both marks the picks and classifies them, and only these picks'
 * nullifiers: the pool client derives none for a note it no longer holds.
 */
async function earlierPicks(st: State, attempts: readonly Attempt[], signal: AbortSignal): Promise<PickPatch[] | null> {
	const session = st.deps.session
	const records = await session.records()
	if (signal.aborted) return null
	const prior = new Set(records.filter(isPrior).map((r) => r.nullifier))
	if (prior.size === 0) return null
	const nullifiers = await Promise.all(attempts.map((a) => session.nullifierOf(a.note)))
	const marked = attempts.filter((_, i) => prior.has(nullifiers[i] ?? -1n))
	const found = await Promise.all(marked.map((a) => priorAttempt(session, a.note, records)))
	if (signal.aborted) return null
	const placed = new Map<bigint, PickPatch>()
	marked.forEach((a, i) => {
		const f = found[i]
		if (f) placed.set(a.note, foundPick(st, f, a.note))
	})
	return placed.size === 0 ? null : attempts.map((a) => placed.get(a.note) ?? { note: a.note, state: "open" })
}

/**
 * Settles a run before its proofs when a pick's note has an earlier record (`earlierPicks`): nothing is proved or sent,
 * and the screen shows each pick as that record, or its absence, says. A journal read that fails settles it so too,
 * as a failure with every pick open. A run stopped during the read ends here too, its screen dropping both; `false`
 * lets the run go on to its proofs.
 */
async function settledOnJournal(st: State, attempts: readonly Attempt[], emit: Dispatch, signal: AbortSignal): Promise<boolean> {
	let placed: PickPatch[] | null
	try {
		placed = await earlierPicks(st, attempts, signal)
	} catch (err) {
		emit(failure(codeOf(err) ?? "RPC_FAILED", "preparing"))
		emit({ type: "batch-settled", picks: attempts.map((a): PickPatch => ({ note: a.note, state: "open" })) })
		return true
	}
	if (signal.aborted) return true
	if (placed === null) return false
	emit({ type: "batch-settled", picks: placed })
	return true
}

/** Proves and sends `picks` as one run, then places each pick. The caller has checked the context and the notes. */
async function runBatch(
	st: State,
	picks: readonly { note: bigint; amount: bigint }[],
	recipient: string,
	emit: Dispatch,
	signal: AbortSignal,
): Promise<readonly BridgeRecordView[]> {
	if (picks.some((p) => st.active.has(p.note))) {
		emit({ type: "refused", code: "IN_FLIGHT" })
		return []
	}
	const ctx = st.deps.context()
	for (const p of picks) st.active.add(p.note)
	const attempts = picks.map((p) => freeze(st, { note: p.note, amount: p.amount, recipient }, ctx))
	const first = attempts[0] as Attempt
	emit({ type: "batch", attempts })
	const run: RunState = { during: "preparing", handedOff: false, binding: null }
	try {
		if (await settledOnJournal(st, attempts, emit, signal)) return []
		const proofs = await proveAll(st, attempts, emit, signal)
		run.during = "prepared"
		run.binding = st.binding
		emit({ type: "proved" })
		const outcomes = await sendAll(st, proofs, attempts, sendHooks(st, first, emit, signal, run))
		emit({ type: "batch-settled", picks: outcomes.map((o) => placeOutcome(st, o)) })
		return outcomes.flatMap((o) => (o.outcome === "bridged" ? [o.record] : []))
	} catch (err) {
		await afterRun(st, err, attempts, run, emit, signal)
		return []
	} finally {
		for (const p of picks) st.active.delete(p.note)
	}
}

/** Why the open picks of `batch` must not go again at all, or `null`. */
function restRefusal(st: State, batch: BatchRun, open: readonly BatchPick[]): UiCode | null {
	// A claim chunk's answer would otherwise land as the screen's failure in the middle of the run.
	if (batchRunning(st) || st.chunk.running) return "IN_FLIGHT"
	const refused = st.deps.claimRefusal() ?? contextRefusal(batch.recipient, st.deps.context(), st.deps.deployment.chainId)
	if (refused !== null) return refused
	// Another run's hold ends with that run, which places its note.
	return open.some((p) => st.active.has(p.note)) ? "IN_FLIGHT" : null
}

/**
 * An open pick whose note this session holds itself, which no journal read shows: gone through, its result unread,
 * which outranks a reading of its note spent, or closed. `null` while neither holds it.
 */
function heldPick(st: State, note: bigint): (PickPatch & { code: UiCode }) | null {
	if (st.mined.has(note)) return { ...held(st, note, st.mined.get(note)), code: "MINED_UNREAD" }
	const closed = st.closed.get(note)
	return closed === undefined ? null : { note, state: "closed", code: closed }
}

async function sendRest(
	st: State,
	batch: BatchRun,
	dispatch: Dispatch,
	signal: AbortSignal,
	shown?: ShownContext,
): Promise<readonly BridgeRecordView[]> {
	const emit = ownScreen(dispatch, signal)
	const open = batch.picks.filter((p) => p.state === "open")
	if (batch.running || open.length === 0) return []
	// Nothing awaits from here to `runBatch`'s freeze.
	const refused = drifted(st, shown) ?? refusalEvent(restRefusal(st, batch, open))
	if (refused !== null) {
		emit(refused)
		return []
	}
	// This session's own holds are placed at once, and the press sends nothing; the next takes the others. A reading's
	// hold is not placed from memory: the run's journal read places a note still held before any proof, and a hold with
	// no record left lifts at the next reading.
	const holds = open.flatMap((p) => heldPick(st, p.note) ?? [])
	if (holds.length > 0) {
		emit({ type: "picks", picks: holds, pressed: true })
		return []
	}
	return asBatchRun(st, signal, () => runBatch(st, open, batch.recipient, emit, signal))
}

/** Check again for one pick: reads only, as `check` does, and places the pick from what it finds. */
async function checkPick(
	st: State,
	pick: BatchPick,
	recipient: AztecAddress,
	dispatch: Dispatch,
	signal: AbortSignal,
): Promise<BridgeRecordView | null> {
	if (st.active.has(pick.note)) return null
	const seq = st.seq
	const look = (st.pickLooks.get(pick.note) ?? 0) + 1
	st.pickLooks.set(pick.note, look)
	const stale = () => signal.aborted || st.seq !== seq || st.pickLooks.get(pick.note) !== look
	try {
		const found = await checkAttempt(st.deps.session, pick.note, recipient)
		if (stale()) return null
		const patch = rereadPick(st, pick, found)
		dispatch({ type: "picks", picks: [patch] })
		return patch.claim === "waiting" ? (patch.record ?? null) : null
	} catch (err) {
		if (stale()) return null
		// A failed read leaves a pick held gone through as it was, by the same rule as any reading.
		if (pick.code === "MINED_UNREAD") dispatch({ type: "picks", picks: [minedPick(st, pick, null)] })
		dispatch({ type: "refused", code: codeOf(err) ?? "RPC_FAILED" })
		return null
	}
}

const bridgedPicks = (picks: readonly BatchPick[]): BridgedPick[] =>
	picks.filter((p): p is BridgedPick => p.state === "bridged" && p.record !== undefined)

/**
 * How long ready messages wait for the rest of their bridge once the first is ready. An Inbox bucket can
 * roll over inside one Ethereum block, which puts the rest of a transaction's messages in the next
 * checkpoint, one Aztec slot later (72 s on the local stack and in the fixtures); a message still not
 * ready past that (a copied transaction a reorg dropped) must not hold back the others.
 */
export const READY_TOGETHER_MS = 120_000

/**
 * Waits on `waiting`'s messages until every wait has settled, or until `READY_TOGETHER_MS` after the
 * first is ready, then stops the waits still out. A failed wait marks its pick `unread` at once.
 * Returns the notes ready by then and the picks whose wait was still out.
 */
async function readyTogether(st: State, waiting: readonly BridgedPick[], dispatch: Dispatch, signal: AbortSignal) {
	const local = new AbortController()
	const stop = () => local.abort()
	signal.addEventListener("abort", stop, { once: true })
	const ready = new Set<bigint>()
	const failed = new Set<bigint>()
	let first = () => {}
	const firstReady = new Promise<void>((resolve) => {
		first = resolve
	})
	const waits = waiting.map((p) =>
		st.deps.session.waitClaimable(p.record, local.signal).then(
			() => {
				ready.add(p.note)
				first()
			},
			() => {
				if (local.signal.aborted) return
				failed.add(p.note)
				dispatch({ type: "picks", picks: [{ note: p.note, claim: "unread" }] })
			},
		),
	)
	await Promise.race([Promise.all(waits), firstReady.then(() => st.deps.timer.sleep(READY_TOGETHER_MS, local.signal))])
	const late = waiting.filter((p) => !ready.has(p.note) && !failed.has(p.note))
	signal.removeEventListener("abort", stop)
	local.abort()
	return { ready: [...ready], late }
}

/**
 * Waits on every bridged pick's message and marks the ready ones together, so one claim carries them
 * all, as `readyTogether` bounds the wait; a pick still waiting past the bound is left `unread`, for
 * Check again. It never shows as the screen's failure, which a Send the rest under way owns. `alone`
 * (a batch read back after a reload) marks each pick as its own wait settles, so none holds another.
 */
async function followBatch(st: State, picks: readonly BatchPick[], dispatch: Dispatch, signal: AbortSignal, alone = false): Promise<void> {
	const bridged = bridgedPicks(picks)
	const held = bridged.filter((p) => st.claims.has(p.record))
	if (held.length > 0 && !signal.aborted)
		dispatch({
			type: "picks",
			picks: held.map((p) => ({ note: p.note, claim: "pending", claimTx: st.claims.get(p.record) ?? null })),
		})
	const waiting = bridged.filter((p) => !st.claims.has(p.record) && p.claim !== "ready")
	if (waiting.length === 0 || signal.aborted) return
	if (alone) return followAlone(st, waiting, dispatch, signal)
	const { ready, late } = await readyTogether(st, waiting, dispatch, signal)
	const marks: PickPatch[] = [
		...ready.map((note): PickPatch => ({ note, claim: "ready" })),
		...late.map((p): PickPatch => ({ note: p.note, claim: "unread" })),
	]
	if (marks.length > 0 && !signal.aborted) dispatch({ type: "picks", picks: marks })
}

async function followAlone(st: State, waiting: readonly BridgedPick[], dispatch: Dispatch, signal: AbortSignal): Promise<void> {
	await Promise.all(
		waiting.map(async (p) => {
			const claim = await st.deps.session.waitClaimable(p.record, signal).then(
				() => "ready" as const,
				() => "unread" as const,
			)
			if (!signal.aborted) dispatch({ type: "picks", picks: [{ note: p.note, claim }] })
		}),
	)
}

/** `p`, or `null` as soon as `signal` aborts, so a read that never settles cannot hold the chunk. */
function unlessAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T | null> {
	if (signal.aborted) return Promise.resolve(null)
	return new Promise((resolve) => {
		const stop = () => resolve(null)
		signal.addEventListener("abort", stop, { once: true })
		p.then(resolve, () => resolve(null)).finally(() => signal.removeEventListener("abort", stop))
	})
}

/**
 * What `stalePicks` makes of one pick, from the journal's record under its id and `recover`'s listing
 * (by id; `null`: that read failed). `recover` checks the recipient on chain, so a listing decides by
 * amount and receipt; otherwise only a journal record of the same recipient and amount speaks for the
 * pick, as an earlier attempt under the id can name another of each: claimed by the message it showed
 * (`sameClaim`), or claimable under its receipt. Any other read (a node behind, a reorganisation, a claim of
 * another message) makes it `unread`.
 */
function staleOf(p: BridgedPick, seen: BridgeRecordView | undefined, listed: ReadonlyMap<string, BridgeRecordView> | null): PickPatch[] {
	const unread: PickPatch[] = [{ note: p.note, claim: "unread" }]
	const mine = seen?.recipient === p.record.recipient && seen.amount === p.record.amount
	// The journal's claimed reading of this claim wins over a listing, which can lag the claim that consumed it.
	if (mine && seen?.step === "claimed" && sameClaim(p.record.receipt, seen.receipt))
		return [{ note: p.note, state: "claimed", record: p.record }]
	const entry = listed?.get(p.record.id)
	if (entry !== undefined) return entry.amount === p.record.amount && shows(p.record.receipt, entry.receipt) ? [] : unread
	return listed === null || (mine && seen?.step === "claimable" && shows(p.record.receipt, seen.receipt)) ? [] : unread
}

/**
 * `picks` read again before their chunk goes, as the claim's own check reads them, or `null` once
 * `signal` aborts. Per pick (`staleOf`): one the journal reads claimed under its claim, at the pick's
 * recipient and amount (core reads that from the chain), is claimed, whatever `recover` lists or even when
 * it failed; one `recover` lists stays at the card's amount and is `unread` at another; one it does not list
 * stays when the journal reads it claimable so, and is otherwise `unread` once both reads are in, for Check again. So one stale record
 * leaves the chunk instead of refusing it. With the journal unread nothing is dropped here, and the
 * adapter's own check refuses the chunk.
 */
async function stalePicks(
	st: State,
	picks: readonly BridgedPick[],
	recipient: AztecAddress,
	signal: AbortSignal,
): Promise<PickPatch[] | null> {
	const reads = await unlessAborted(Promise.allSettled([st.deps.session.records(), st.deps.session.recover(recipient)]), signal)
	if (reads === null) return null
	const [journal, open] = reads
	if (journal.status === "rejected") return []
	const seen = new Map(journal.value.map((r) => [r.id, r]))
	const listed = open.status === "fulfilled" ? new Map(open.value.map((r) => [r.id, r])) : null
	return picks.flatMap((p) => staleOf(p, seen.get(p.record.id), listed))
}

/** A chunk's outcome on its picks; a failure also shows as the screen's, each pick as `reread` found it. */
function chunkEvents(chunk: readonly BridgedPick[], event: BridgeEvent, reread: readonly PickPatch[]): BridgeEvent[] {
	const each = (patch: Omit<PickPatch, "note">): PickPatch[] => chunk.map((p) => ({ note: p.note, ...patch }))
	if (event.type === "claimed")
		return [{ type: "picks", picks: chunk.map((p) => ({ note: p.note, state: "claimed", record: p.record })) }]
	if (event.type === "claim-pending") return [{ type: "picks", picks: each({ claim: "pending", claimTx: event.txHash }) }]
	if (event.type === "claim-declined") return [{ type: "picks", picks: each({ claim: "ready" }), notice: { kind: "claim-declined" } }]
	return [{ type: "picks", picks: reread }, event]
}

/**
 * A failed chunk's picks: those its refusal names as read claimed are claimed, and the rest are read
 * again, reads only, so a claimed one leaves the next chunk instead of being resent with it. A pick
 * whose bridge is still found with the receipt it showed stays ready, and one that cannot be read too;
 * one found with another receipt waits on that one.
 */
function rereadChunk(st: State, chunk: readonly BridgedPick[], claimed: ReadonlySet<string>): Promise<PickPatch[]> {
	return Promise.all(
		chunk.map(async (p): Promise<PickPatch> => {
			if (claimed.has(p.record.id)) return { note: p.note, state: "claimed", record: p.record }
			const ready: PickPatch = { note: p.note, claim: "ready" }
			try {
				const patch = rereadPick(st, p, await checkAttempt(st.deps.session, p.note, p.record.recipient))
				return patch.claim === "waiting" && shows(p.record.receipt, patch.record?.receipt) ? { ...patch, ...ready } : patch
			} catch {
				return ready
			}
		}),
	)
}

/** Rethrows a chunk's failure once the records it names as read claimed are in `into`. */
const noteClaimed =
	(into: Set<string>) =>
	(err: unknown): never => {
		for (const id of claimedOf(err)) into.add(id)
		throw err
	}

/**
 * The next chunk: the claim card's picks (`readyChunk`, one transaction's calls) with no claim of the
 * page out, read again (`stalePicks`), less the stale ones, so it never carries a pick the card did not
 * show. The page's Aztec send and the chunk are held, and the picks show as sending, from the read on:
 * no other send starts and no other bridge replaces the screen until the chunk settles.
 */
async function claimBatch(st: State, picks: readonly BatchPick[], dispatch: Dispatch, signal: AbortSignal): Promise<void> {
	const card = readyChunk(picks, claimsPerTx(st.deps.deployment.claimS1 === true)).filter((p) => !st.claims.has(p.record))
	const [lead] = card
	if (!lead || st.chunk.running) return
	if (batchRunning(st)) return dispatch({ type: "refused", code: "IN_FLIGHT" })
	const ctx = st.deps.context()
	const release = startClaim(st, lead.record, ctx, dispatch)
	if (release === null) return
	st.chunk.running = true
	try {
		dispatch({ type: "picks", picks: card.map((p) => ({ note: p.note, claim: "sending" })) })
		const stale = await stalePicks(st, card, lead.record.recipient, signal)
		if (stale === null || signal.aborted) return
		if (stale.length > 0) dispatch({ type: "picks", picks: stale })
		const gone = new Set(stale.map((p) => p.note))
		const chunk = card.filter((p) => !gone.has(p.note))
		if (chunk.length > 0) await sendChunk(st, { chunk, ctx, release }, dispatch, signal)
	} finally {
		st.chunk.running = false
		release()
	}
}

/** Sends `chunk` in one Aztec transaction from its recipient, under the send `release` frees; the caller holds the chunk as out. */
async function sendChunk(
	st: State,
	{ chunk, ctx, release }: { chunk: readonly BridgedPick[]; ctx: LiveContext; release: () => void },
	dispatch: Dispatch,
	signal: AbortSignal,
): Promise<void> {
	const from = (chunk[0] as BridgedPick).record.recipient
	const ids = chunk.map((p) => p.record.id)
	let event: BridgeEvent
	let reread: PickPatch[] = []
	const claimed = new Set<string>()
	try {
		const c = claimContext(st, ctx, from)
		for (const p of chunk) st.claims.set(p.record, null)
		const checked = checkedOf(
			from,
			chunk.map((p) => p.record),
		)
		event = await sendClaim(st, c, signal, (on) => batchPort(st).claim(ids, on, checked).catch(noteClaimed(claimed)), release)
		// Read while the chunk still counts as out, so no batch send starts before its events land.
		if (event.type === "failed" && !signal.aborted) reread = (await unlessAborted(rereadChunk(st, chunk, claimed), signal)) ?? []
	} finally {
		release()
	}
	// A pending claim keeps every record of its chunk blocked: the page never resends them.
	for (const p of chunk) {
		if (event.type === "claim-pending") st.claims.set(p.record, event.txHash)
		else st.claims.delete(p.record)
	}
	if (!signal.aborted) for (const e of chunkEvents(chunk, event, reread)) dispatch(e)
}

/**
 * One driver per open session. `submit` freezes an attempt and runs it to a mined record; `follow`
 * waits for it to become claimable (also after a reload); `claim` sends it from its recipient. The
 * batch calls do the same for the picks of one bridge of several notes, which the machine keeps.
 */
export function createBridgeDriver(deps: DriverDeps) {
	const { sends: active, claims, chunk, lock } = deps.outstanding
	const st: State = {
		deps,
		seq: 0,
		looks: 0,
		pickLooks: new Map(),
		binding: null,
		active,
		inFlight: new Set(),
		mined: minedOf(deps.outstanding, deps.session.owner),
		unsettled: new Set(),
		closed: new Map(),
		claims,
		chunk,
		lock,
		batchRun: null,
	}
	return {
		/** Preflight and warm-up for the connected recipient, ahead of Submit. */
		preflight: (recipient: string, dispatch: Dispatch, signal: AbortSignal) => preflight(st, recipient, dispatch, signal),
		/**
		 * A second call for a note whose Submit is under way is ignored; refused with `IN_FLIGHT` while a claim
		 * chunk is out, and with `CONTEXT_CHANGED` once the wallets moved off `flags.shown`.
		 */
		submit: (input: SubmitInput, dispatch: Dispatch, signal: AbortSignal, flags: Flags = {}) =>
			submit(st, input, dispatch, signal, flags),
		/** Reads only; the record when it found one to follow. */
		check: (input: CheckInput, dispatch: Dispatch, signal: AbortSignal) => check(st, input, dispatch, signal),
		follow: (record: BridgeRecordView, dispatch: Dispatch, signal: AbortSignal) => follow(st, record, dispatch, signal),
		claim: (record: BridgeRecordView, dispatch: Dispatch, signal: AbortSignal) => claim(st, record, dispatch, signal),
		/** The most the main form can bridge now and the notes no amount picks; reads the notes and the batch limit. */
		bridgeable: () => bridgeable(st),
		/**
		 * The main form's Submit: picks the notes, then sends one as `submit` does or several in one
		 * Ethereum transaction. Resolves with the records bridged, for `followBatch`. Refused with
		 * `IN_FLIGHT` while another batch send of this driver is under way.
		 */
		submitBatch: (input: BatchInput, dispatch: Dispatch, signal: AbortSignal) => submitBatch(st, input, dispatch, signal),
		/**
		 * Send the rest: only a settled batch's open picks, at the amounts they were picked for. Refused
		 * with `IN_FLIGHT` while another batch send or a claim chunk is under way, and with `CONTEXT_CHANGED`
		 * once the wallets moved off `shown`.
		 */
		sendRest: (batch: BatchRun, dispatch: Dispatch, signal: AbortSignal, shown?: ShownContext) =>
			sendRest(st, batch, dispatch, signal, shown),
		/** Check again for one pick; reads only. The record when it found the bridge. */
		checkPick: (pick: BatchPick, recipient: AztecAddress, dispatch: Dispatch, signal: AbortSignal) =>
			checkPick(st, pick, recipient, dispatch, signal),
		followBatch: (picks: readonly BatchPick[], dispatch: Dispatch, signal: AbortSignal, alone = false) =>
			followBatch(st, picks, dispatch, signal, alone),
		/**
		 * Claims the next chunk of ready picks in one Aztec transaction; ignored while another chunk is out,
		 * refused with `IN_FLIGHT` while a batch send is under way.
		 */
		claimBatch: (picks: readonly BatchPick[], dispatch: Dispatch, signal: AbortSignal) => claimBatch(st, picks, dispatch, signal),
		/** The notes with a Submit under way here, which reconciliation must not take for unconfirmed. */
		submitting: (): ReadonlySet<bigint> => new Set(st.active),
		/** The notes whose transaction went through here, its result unread, each with its hash when known. */
		wentThrough: (): ReadonlyMap<bigint, Hash | undefined> => new Map(st.mined),
		/** Whether a claim chunk of this page is out, read now rather than from the screen, which can lag it. */
		claiming: (): boolean => st.chunk.running,
		/**
		 * The last reconciliation: notes pending at the RPC, each refusing a Submit until it leaves the set,
		 * notes unconfirmed or still sending, which a batch never picks, and notes gone through here that it
		 * shows the fate of. Every other note gone through here stays held (`heldNotes`), whatever the reading omits.
		 */
		hold: (
			notes: ReadonlySet<bigint>,
			unsettled: ReadonlySet<bigint> = new Set(),
			released: ReadonlyMap<bigint, Hash | undefined> = new Map(),
		) => {
			// A reading that judged another attempt, cached or begun before this one went through, frees nothing.
			for (const [n, h] of released) if (st.mined.has(n) && st.mined.get(n) === h) st.mined.delete(n)
			st.inFlight = notes
			st.unsettled = unsettled
		},
	}
}

export type BridgeDriver = ReturnType<typeof createBridgeDriver>
