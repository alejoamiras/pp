/**
 * View models: what the screens render, derived from port data and the bridge machine. Every age is
 * chain time from `ChainClock`, labelled as such; the browser's clock would be wrong on a local chain,
 * where time moves only with blocks.
 */
import type { PoolNoteStatus, PoolNoteView, RootRecord } from "./stack-types"
import {
	awaitsWallet,
	type BatchPick,
	type BatchRun,
	type BridgeMachine,
	type ClaimStage,
	type Drift,
	type Failure,
	holdsStop,
	type Notice,
	type Offer,
	type PickState,
	provesBridge,
	sameTx,
	stalls,
} from "./bridge-machine"
import { chainName } from "./chain"
import { messageOf, type PageOffers, pageMessageOf, reprovingMessage, type UiCode } from "./errors"
import type { ChainClock } from "./ports"
import type { StepStatus, Tone } from "../ui"
import { shortHex } from "../ui/format"

const NOTE_COPY: Record<PoolNoteStatus, { text: string; tone: Tone } | null> = {
	inactive: { text: "Unknown", tone: "neutral" },
	pending: { text: "Not approved yet", tone: "wait" },
	approved: { text: "Approved", tone: "ok" },
	revoked: { text: "Approval withdrawn", tone: "bad" },
	exiting: { text: "Leaving the pool", tone: "attn" },
	spent: null,
	exited: null,
}

const NOT_BRIDGEABLE: Partial<Record<PoolNoteStatus, string>> = {
	inactive: "The pool has not classified this note",
	pending: "The pool has not approved this note",
	revoked: "The pool withdrew this note's approval; it can return",
	exiting: "This note is leaving the pool; it can return after a reorg",
}

export interface NoteRow {
	note: PoolNoteView
	text: string
	tone: Tone
	/** Why there is no bridge for this note; absent when it can be bridged. */
	blocked?: string
}

export interface PoolNotesView {
	rows: NoteRow[]
	/** Zero-value notes (a whole-note bridge leaves one), shown as a count. */
	emptyCount: number
}

/** Spent and exited notes are hidden; only approved notes with a value offer a bridge. */
export function poolNotesView(notes: readonly PoolNoteView[]): PoolNotesView {
	const rows: NoteRow[] = []
	let emptyCount = 0
	for (const note of notes) {
		const copy = NOTE_COPY[note.status]
		if (copy === null) continue
		if (note.value === 0n) {
			emptyCount++
			continue
		}
		const blocked = NOT_BRIDGEABLE[note.status]
		rows.push({ note, ...copy, ...(blocked ? { blocked } : {}) })
	}
	return { rows, emptyCount }
}

export interface ChainAge {
	seconds: bigint
	text: string
}

/** Beside a record's posted age, which with no re-post on a timer can read hours. */
export const REPOSTED_ON_CHANGE = "The list is posted again only when it changes."

/** `then` and `now` are chain timestamps in seconds. A `then` ahead of `now` reads as just now. */
export function chainAge(then: bigint, now: bigint): ChainAge {
	const seconds = now > then ? now - then : 0n
	const unit =
		seconds < 60n
			? `${seconds} s`
			: seconds < 3600n
				? `${seconds / 60n} min`
				: seconds < 86_400n
					? `${seconds / 3600n} h`
					: `${seconds / 86_400n} d`
	return { seconds, text: seconds === 0n ? "just now (chain time)" : `${unit} ago (chain time)` }
}

/** How long ago the allow list was posted, against the latest Aztec block. */
export async function allowListAge(clock: Pick<ChainClock, "aztecNow">, record: RootRecord): Promise<ChainAge> {
	return chainAge(record.rootTime, await clock.aztecNow())
}

const STEPS = [
	{ key: "prepared", name: "Prepared" },
	{ key: "submitted", name: "Submitted" },
	{ key: "mined", name: "Mined" },
	{ key: "claimable", name: "Claimable" },
	{ key: "claiming", name: "Claiming" },
	{ key: "claimed", name: "Claimed" },
] as const
const INDEX: Record<string, number> = { preparing: 0, prepared: 1, submitted: 2, mined: 3, claimable: 4, claiming: 4, claimed: 6 }

export interface BridgeView {
	steps: { key: string; name: string; status: StepStatus }[]
	/** The failure's sentence, or `null`. */
	message: string | null
	offer: Offer | null
	/** One line per notice, oldest first. */
	log: string[]
}

/**
 * A frozen send refused for a changed wallet: what moved, to switch back to (the account, on the
 * network), and the owner to sign in as; when its screen showed no account, to start over instead.
 */
function driftText(code: UiCode, d: Drift, page: PageOffers): string {
	const changed = pageMessageOf(code, page)
	if (d.account === null) return `${changed} Reopen the bridge from Balances.`
	const back = [d.account ? shortHex(d.account) : null, d.chainId !== undefined ? chainName(d.chainId) : null]
		.filter((x) => x !== null)
		.join(" on ")
	const owner = d.owner ? shortHex(d.owner) : null
	if (back && owner) return `${changed} Switch your Ethereum wallet back to ${back} and sign in again as ${owner} to send it.`
	if (back) return `${changed} Switch your Ethereum wallet back to ${back} to send it.`
	return owner ? `${changed} Sign in again as ${owner} to send it.` : changed
}

function noticeText(n: Notice, page: PageOffers): string {
	if (n.kind === "reproving") return reprovingMessage(n.code)
	if (n.kind === "refused") return n.drift ? driftText(n.code, n.drift, page) : pageMessageOf(n.code, page)
	if (n.kind === "declined") return messageOf("WALLET_REJECTED")
	return "The wallet declined the claim. Claim again when you are ready."
}

/**
 * The step list: steps before the current one are done; a failure marks the step it stopped, and a send that may not
 * have gone out marks Submitted itself, as do a stop after the handoff with no transaction known and a send the wallet
 * has not answered. Sentences are `page`'s.
 */
export function bridgeView(m: BridgeMachine, page: PageOffers): BridgeView {
	const failed = m.failure !== null && typeof m.step === "object"
	const unhashed = m.failure?.during === "submitted" && m.l1TxHash === null && m.failure.l1TxHash === undefined
	const stopped = m.failure?.code === "UNCERTAIN" || unhashed ? "prepared" : (m.failure?.during ?? "preparing")
	const current = failed ? INDEX[stopped] : INDEX[awaitsWallet(m) ? "prepared" : (m.step as string)]
	const steps = STEPS.map((s, i) => ({
		...s,
		status: (i < (current ?? 0) ? "done" : i === current ? (failed ? "failed" : "current") : "todo") as StepStatus,
	}))
	return {
		steps,
		message: m.failure ? pageMessageOf(m.failure.code, page) : null,
		offer: m.failure?.offer ?? null,
		log: m.notices.map((n) => noticeText(n, page)),
	}
}

/**
 * What a batch pick offers, from its own state alone. `send-rest` goes to open picks only; an
 * unconfirmed one may still land, so it gets Check again and the single explicit retry, which its code
 * `IN_FLIGHT` hides, and `MINED_UNREAD`, whose transaction went through. A Send again sends nothing while an earlier attempt is pending at the RPC:
 * bridge-core refuses it `IN_FLIGHT`, `acceptUncertain` or not. A bridged pick whose wait failed gets
 * Check again, which waits again. Claimed and closed picks offer nothing.
 */
export type PickAction = "claim" | "send-rest" | "check" | "retry"

/**
 * A batch stop saying a transaction went through that no pick holds: bridge-core named no note, so any
 * unconfirmed pick may be the one, and no pick offers a send (Send again or Send the rest) until a reading
 * places it; Check again stays.
 */
export const unattributed = (picks: readonly BatchPick[], stop: Failure | null): boolean =>
	stop?.code === "MINED_UNREAD" && !picks.some((p) => holdsStop(p, stop))

/** `withheld`: the batch's stop is `unattributed`. */
export function pickActions(p: BatchPick, withheld = false): readonly PickAction[] {
	if (p.state === "bridged") return p.claim === "ready" ? ["claim"] : p.claim === "unread" ? ["check"] : []
	if (p.state === "open") return withheld ? [] : ["send-rest"]
	if (p.state !== "unconfirmed") return []
	return withheld || p.code === "IN_FLIGHT" || p.code === "MINED_UNREAD" || p.code === "NOTE_UNREAD" ? ["check"] : ["check", "retry"]
}

/**
 * Where a batch's notes stand while the page sends and claims nothing through the enclave signer, said only of the
 * notes known to be so: one whose claim is out or unread may be claimed already, and its row says so. A bridge's record
 * may be this browser's or read back from the chain, so the line rests on what holds for both. Empty when none is.
 */
export function heldNotesLine(picks: readonly BatchPick[], withheld: boolean): string {
	const unclaimed = picks.some((p) => p.state === "bridged" && (p.claim === "waiting" || p.claim === "ready"))
	return [
		...(picks.some((p) => p.state === "open") ? ["Its notes left to send stay in the pool."] : []),
		...(unclaimed
			? [
					"Its notes waiting for Aztec or ready to claim stay unclaimed, and can be picked up again from your bridge-keys signature and the chain.",
				]
			: []),
		...(picks.some((p) => pickActions(p, withheld).includes("check")) ? ["Check again only reads, and sends nothing."] : []),
	].join(" ")
}

const PICK_COPY: Record<PickState, { text: string; tone: Tone }> = {
	picked: { text: "In this bridge", tone: "wait" },
	bridged: { text: "Bridged", tone: "ok" },
	claimed: { text: "Claimed", tone: "ok" },
	open: { text: "Not sent", tone: "attn" },
	unconfirmed: { text: "Unconfirmed", tone: "attn" },
	closed: { text: "Spent elsewhere", tone: "bad" },
}

const CLAIM_COPY: Record<ClaimStage, { text: string; tone: Tone }> = {
	waiting: { text: "Bridged; waiting for Aztec", tone: "wait" },
	ready: { text: "Ready to claim", tone: "ok" },
	sending: { text: "Claiming", tone: "wait" },
	pending: { text: "Claim pending", tone: "attn" },
	unread: { text: "Bridged; could not check Aztec", tone: "attn" },
}

/** The words for a note an earlier transaction of ours holds while the RPC has it pending, wherever the page lists one. */
export const IN_FLIGHT_STATE = "Waiting for the Ethereum transaction"
/** A record's state once its transaction went through and the page has not read the result. */
export const WENT_THROUGH_STATE = "Went through; its result not read yet"

/** An open pick whose transaction went out and reverted: its note stays in the pool, and it was sent. */
export const pickReverted = (p: BatchPick): boolean => p.state === "open" && p.code === "REVERTED"

/** A pick's state as a word on its tone; a bridged pick shows its claim's stage. */
export function pickBadge(p: BatchPick): { text: string; tone: Tone } {
	if (p.state === "bridged" && p.claim) return CLAIM_COPY[p.claim]
	if (p.state === "unconfirmed" && p.code === "IN_FLIGHT") return { text: IN_FLIGHT_STATE, tone: "wait" }
	if (p.state === "unconfirmed" && p.code === "NOTE_UNREAD") return { text: "Not known yet", tone: "attn" }
	return pickReverted(p) ? { text: "Reverted", tone: "attn" } : PICK_COPY[p.state]
}

/**
 * Where a batch stands: while a run is under way, proving or sending; once it settles, `stopped` as
 * soon as any pick did not go through or a failure stands, else the stage of its claim.
 */
export type BatchStage = "proving" | "sending" | "waiting" | "claimable" | "claiming" | "pending" | "claimed" | "stopped"

function claimStage(picks: readonly BatchPick[]): BatchStage {
	const stages = new Set(picks.map((p) => p.claim))
	if (stages.has("sending")) return "claiming"
	if (stages.has("ready")) return "claimable"
	return stages.has("pending") ? "pending" : "waiting"
}

export function batchStage(m: BridgeMachine): BatchStage | null {
	const b = m.batch
	if (!b) return null
	if (b.running) return m.failure ? "stopped" : m.step === "preparing" ? "proving" : "sending"
	if (b.picks.every((p) => p.state === "claimed")) return "claimed"
	if (m.failure || b.picks.some(stalls)) return "stopped"
	return claimStage(b.picks)
}

/** The bridge on screen is claimed, one note's or every note of its batch: nothing is left to do on it. */
export const bridgeFinished = (m: BridgeMachine): boolean => m.step === "claimed" || batchStage(m) === "claimed"

type BatchStep = { key: string; name: string; status: StepStatus; meta?: string }

/** Prove, Send and Claim at each stage; a stopped batch fails at proving, at the send when nothing went, or waits on its claim. */
const STEPS_AT: Record<Exclude<BatchStage, "stopped">, readonly [StepStatus, StepStatus, StepStatus]> = {
	proving: ["current", "todo", "todo"],
	sending: ["done", "current", "todo"],
	waiting: ["done", "done", "current"],
	claimable: ["done", "done", "current"],
	claiming: ["done", "done", "current"],
	pending: ["done", "done", "current"],
	claimed: ["done", "done", "done"],
}

/** Whether a revert's stop may call its note unspent: the pick holding its own transaction reads open as reverted. */
export const revertLeavesUnspent = (picks: readonly BatchPick[], stop: Failure): boolean =>
	picks.some((p) => p.state === "open" && p.code === "REVERTED" && sameTx(p.record?.l1TxHash ?? p.l1TxHash, stop.l1TxHash))

/**
 * A settled batch whose last run ended with no failure before its first proof: the journal placed its picks, and that
 * run proved and sent nothing. A batch read back after a reload ran nothing on this page (`of` 0), and is not one.
 */
export const stoppedBeforeProof = (b: BatchRun, f: Failure | null): boolean => f === null && !b.running && b.of > 0 && b.proved === 0

function stoppedSteps(m: BridgeMachine, picks: readonly BatchPick[]): readonly [StepStatus, StepStatus, StepStatus] {
	if (m.failure?.during === "preparing") return ["failed", "todo", "todo"]
	// Nothing of that run was proved or sent; only a pick bridged earlier and not yet claimed has a claim to wait on.
	if (m.batch && stoppedBeforeProof(m.batch, m.failure))
		return ["todo", "todo", picks.some((p) => p.state === "bridged") ? "current" : "todo"]
	return picks.some(provesBridge) ? ["done", "done", "current"] : ["done", "failed", "todo"]
}

/** A batch's three steps: every proof, its one Ethereum transaction, then the claim. */
export function batchSteps(m: BridgeMachine): BatchStep[] {
	const stage = batchStage(m)
	const b = m.batch
	if (!b || !stage) return []
	const [prove, send, claim] = stage === "stopped" ? stoppedSteps(m, b.picks) : STEPS_AT[stage]
	const meta = stage === "proving" ? { meta: `${Math.min(b.proved + 1, b.of)} of ${b.of}` } : {}
	return [
		{ key: "prove", name: "Prove", status: prove, ...meta },
		{ key: "send", name: "Send", status: send },
		{ key: "claim", name: "Claim", status: claim },
	]
}
