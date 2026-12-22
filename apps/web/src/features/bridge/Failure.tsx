import type { Address } from "viem"
import { useApp, usePageMessage, useSignerVerdict } from "../../app/context"
import { type BatchPick, type BatchRun, claimOut, type Failure, holdsStop, provesBridge, readyChunk } from "../../data/bridge-machine"
import { CLAIMS_PER_TX } from "../../target"
import { messageOf, type PlainCode, REVERTED_READ_SINCE, UNCERTAIN_WORST_CASE, type UiCode } from "../../data/errors"
import { heldNotesLine, pickActions, pickReverted, revertLeavesUnspent, stoppedBeforeProof, unattributed } from "../../data/model"
import { parseAztecAddress } from "../../data/parse"
import type { ScreenAction } from "../../data/screen"
import { ActionButton, Amount, Callout, Facts, shortHex } from "../../ui"
import { RevertLine } from "../actions/shared"
import { OwnerTag } from "../connect/OwnerTag"
import { SwitchNetwork } from "../connect/SwitchNetwork"
import { PickRows } from "./Picks"
import { useClaimReason } from "./reasons"

export const TITLES: Partial<Record<UiCode, string>> = {
	UNCERTAIN: "We can't see your transaction yet",
	MINED_UNREAD: "Your Ethereum transaction went through",
	CLAIMABLE_UNREAD: "Your bridge was sent",
	IN_FLIGHT: "Waiting for your Ethereum transaction",
	CONSUMED_ELSEWHERE: "This note was spent elsewhere",
	PROVE_TIMEOUT: "Proving took too long",
	CONTEXT_CHANGED: "Your wallet changed",
	REVERTED: "The Ethereum transaction reverted",
	CLAIM_REVERTED: "The claim reverted",
	NOTE_UNREAD: "This note's state is not known yet",
}

/** Beside an unconfirmed stop that offers Check again and no Send again, as until a reading names the attempt. */
export const UNCERTAIN_CHECK_ONLY = "Check again reads where that earlier transaction stands; it sends nothing."

/** Above what a Send again of an earlier attempt sends: that attempt's own amount and account, never the form's. */
export const RESENDS_EARLIER = "Send again repeats the earlier transaction, with the amount and Aztec account below."

/** Beside a stop that came while following a bridge already sent, unless its own sentence says so. */
export const AFTER_SEND = "Your bridge was sent on Ethereum before this stop, and nothing more was sent."

const titleOf = (f: Failure): string => TITLES[f.code] ?? (f.afterSend ? "Your bridge was sent" : "The bridge stopped")

function AfterSendLine({ failure }: { failure: Failure }) {
	return failure.afterSend && failure.code !== "CLAIMABLE_UNREAD" ? <p>{AFTER_SEND}</p> : null
}

/** A transaction's hash, so the user can look it up. */
function TxHash({ hash }: { hash: string | null | undefined }) {
	return hash ? <p className="mt-1 w-full font-mono text-xs break-all">{hash}</p> : null
}

/** The hash of a transaction that went through, its result unread. */
function MinedTx({ code, hash }: { code: UiCode | undefined; hash: string | null | undefined }) {
	return code === "MINED_UNREAD" ? <TxHash hash={hash} /> : null
}

/** A pick's codes whose words its row needs beside it: a transaction gone through, one still pending, a spend elsewhere. */
const PICK_SAYS: readonly PlainCode[] = ["MINED_UNREAD", "IN_FLIGHT", "CONSUMED_ELSEWHERE", "NOTE_UNREAD"]

/** A stop's one primary button, from the screen's actions; Check again and the network switch sit beside it. */
const PRIMARY: readonly (readonly [ScreenAction, string])[] = [
	["send-again", "Send again"],
	["prove-again", "Prove again"],
	["try-again", "Try again"],
	["start-again", "Start again"],
	["claim", "Claim again"],
]

/**
 * What an Ethereum send from a frozen screen binds, from its snapshot: the account it sends from, the
 * Aztec account it bridges into, and, where nothing else on the screen shows it, the amount.
 */
export function SendFacts({ amount, sender, recipient }: { amount?: bigint | null; sender: Address | null; recipient: string | null }) {
	const { source } = useApp()
	const { decimals, symbol } = source.deployment
	const into = recipient ? parseAztecAddress(recipient) : null
	const sum =
		amount === undefined
			? []
			: [
					{
						key: "amount",
						term: "Amount",
						value: amount === null ? "—" : <Amount exact value={amount} decimals={decimals} symbol={symbol} />,
					},
				]
	return (
		<Facts
			wide
			facts={[
				...sum,
				{ key: "from", term: "Sent from (Ethereum)", value: sender ? shortHex(sender) : "—", mono: true },
				{ key: "to", term: "Into (Aztec)", value: into ? <OwnerTag address={into} /> : "—" },
			]}
		/>
	)
}

/** The actions that send the frozen subject again on Ethereum. */
const RESENDS: ReadonlySet<ScreenAction> = new Set(["send-again", "prove-again", "try-again"])

/**
 * A stopped bridge: what happened, what was not sent, and the buttons `actions` allows, each acting on
 * the frozen subject; on a live form only Start again, which acts on nothing frozen. After `UNCERTAIN`, Check again
 * reads the journal and the chain and sends nothing; Send again passes `acceptUncertain`. A resend
 * binds the context the screen shows. `resendFacts` puts what a resend binds beside its button, for a
 * screen that shows it nowhere else. With `batch`, each of its notes instead, as `BatchFailure` shows them.
 */
export function FailureCallout({
	failure,
	batch,
	actions = [],
	resendFacts = false,
}: {
	failure: Failure | null
	batch?: BatchRun | null
	actions?: readonly ScreenAction[]
	resendFacts?: boolean
}) {
	if (batch) return <BatchFailure batch={batch} failure={failure} />
	return failure ? <OneFailure failure={failure} actions={actions} resendFacts={resendFacts} /> : null
}

function OneFailure({ failure, actions, resendFacts }: { failure: Failure; actions: readonly ScreenAction[]; resendFacts: boolean }) {
	const { bridge } = useApp()
	const say = usePageMessage()
	const act = (a: ScreenAction) => {
		if (a === "start-again") return bridge.restart()
		if (a === "claim") return void bridge.claim()
		void bridge.resend(a === "send-again")
	}
	const primary = PRIMARY.find(([a]) => actions.includes(a))
	const check = actions.includes("check")
	return (
		<Callout tone="bad" title={titleOf(failure)} role="alert">
			<AfterSendLine failure={failure} />
			<p data-testid="bridge-failure" data-code={failure.code}>
				{say(failure.code)}
			</p>
			<MinedTx code={failure.code} hash={failure.l1TxHash} />
			<RevertLine reason={failure.reason} />
			{actions.includes("send-again") ? <p className="mt-1 font-semibold">{UNCERTAIN_WORST_CASE}</p> : null}
			{failure.code === "UNCERTAIN" && check && !actions.includes("send-again") ? (
				<p className="mt-1">{UNCERTAIN_CHECK_ONLY}</p>
			) : null}
			{actions.some((a) => RESENDS.has(a)) ? <ResendFacts failure={failure} always={resendFacts} /> : null}
			{primary || check || actions.includes("switch-chain") ? (
				<div className="mt-2 flex flex-wrap gap-2">
					{check ? <ActionButton onClick={() => void bridge.check()}>Check again</ActionButton> : null}
					{actions.includes("switch-chain") ? <SwitchNetwork variant="secondary" /> : null}
					{primary ? <PrimaryAction action={primary[0]} label={primary[1]} onClick={() => act(primary[0])} /> : null}
				</div>
			) : null}
		</Callout>
	)
}

function EarlierFacts({ amount, recipient }: { amount: bigint; recipient: string }) {
	const { bridge } = useApp()
	return (
		<div data-testid="resend-facts">
			<p className="mb-1">{RESENDS_EARLIER}</p>
			<SendFacts amount={amount} sender={bridge.subject?.shown?.account ?? null} recipient={recipient} />
		</div>
	)
}

function ResendFacts({ failure, always }: { failure: Failure; always: boolean }) {
	const s = useApp().bridge.subject
	if (failure.intent)
		return (
			<div className="mt-2">
				<EarlierFacts {...failure.intent} />
			</div>
		)
	return always ? (
		<div className="mt-2" data-testid="resend-facts">
			<SendFacts amount={s?.amount ?? null} sender={s?.shown?.account ?? null} recipient={s?.recipient ?? null} />
		</div>
	) : null
}

/** A stop's primary button; Claim again says why it waits, as the driver would refuse the claim. */
function PrimaryAction({ action, label, onClick }: { action: ScreenAction; label: string; onClick(): void }) {
	const { bridge } = useApp()
	const claimReason = useClaimReason()
	return (
		<ActionButton
			variant="primary"
			disabledReason={action === "claim" ? claimReason(bridge.machine.record?.recipient) : undefined}
			onClick={onClick}
		>
			{label}
		</ActionButton>
	)
}

const counted = (n: number, one: string, many: string) => (n === 1 ? one : many.replace("N", String(n)))

/** A pick whose transaction went through: its bridge proved, or read gone through, unread. */
const wentThrough = (p: BatchPick) => provesBridge(p) || p.code === "MINED_UNREAD"

function batchTitle(b: BatchRun, f: Failure | null): string {
	if (f) return TITLES[f.code] ?? "The bridge stopped"
	if (b.picks.every(wentThrough)) return "Every note went through; check again before claiming"
	// A run that stopped before its proofs sent nothing; only an earlier transaction can have taken a note.
	if (!b.picks.every((p) => p.state === "open"))
		return stoppedBeforeProof(b, f) && !b.picks.some(wentThrough) ? "Nothing new was sent" : "Not every note went through"
	return b.picks.some(pickReverted) ? "The Ethereum transaction reverted" : "Nothing was sent"
}

const CLAIM_OUT = "Wait until the claim settles."

/** Why the screen's actions leave out a send for now: a claim of the batch is out, or a send of it runs. */
const sendWait = (batch: BatchRun) => (claimOut(batch) ? CLAIM_OUT : "Wait until the send in progress settles.")

/** A pick's record when its amount or Aztec account is not the one its row and the batch show: the run's own record never is. */
const earlierOf = (pick: BatchPick, batch: BatchRun) =>
	pick.record && (pick.record.amount !== pick.amount || pick.record.recipient !== batch.recipient) ? pick.record : undefined

/**
 * An unconfirmed pick's own two: Check again reads only; Send again resends it alone, as a single
 * bridge, while the screen's actions allow a retry: never beside a claim or a send of the batch,
 * whose answer its own screen would drop. Its Send again repeats its record, whose amount and Aztec account show
 * above them where the row and the batch show others (`earlierOf`). While the page's signer verdict stands
 * (`stopped`), Check again alone.
 */
function PickActions({ pick, batch, withheld, stopped }: { pick: BatchPick; batch: BatchRun; withheld: boolean; stopped: boolean }) {
	const { bridge } = useApp()
	const actions = pickActions(pick, withheld)
	if (!actions.includes("check")) return null
	const resend = actions.includes("retry") && !stopped
	const earlier = resend ? earlierOf(pick, batch) : undefined
	return (
		<>
			{earlier ? <EarlierFacts amount={earlier.amount} recipient={earlier.recipient} /> : null}
			<div className="flex flex-wrap gap-2">
				{pick.code === "MINED_UNREAD" || pick.code === "IN_FLIGHT" ? <TxHash hash={pick.l1TxHash} /> : null}
				<ActionButton onClick={() => void bridge.checkPick(pick)}>Check again</ActionButton>
				{resend ? (
					<ActionButton
						variant="primary"
						disabledReason={bridge.screen.actions.includes("retry") ? undefined : sendWait(batch)}
						onClick={() => void bridge.retryPick(pick)}
					>
						Send again
					</ActionButton>
				) : null}
			</div>
		</>
	)
}

/**
 * The actions on every note of one kind at once, as the screen's actions allow; Send the rest waits while a
 * claim is out. While the page's signer verdict stands (`stopped`), neither.
 */
function BatchActions({ batch, withheld, stopped }: { batch: BatchRun; withheld: boolean; stopped: boolean }) {
	const { bridge } = useApp()
	const claimReason = useClaimReason()
	const allowed = bridge.screen.actions
	const claimable = allowed.includes("claim") ? readyChunk(batch.picks, CLAIMS_PER_TX) : []
	const open = batch.running ? [] : batch.picks.filter((p) => pickActions(p, withheld).includes("send-rest"))
	const claiming = !allowed.includes("send-rest")
	if (stopped || (claimable.length === 0 && open.length === 0)) return null
	return (
		<div className="mt-2 flex flex-wrap gap-2" data-testid="batch-actions">
			{claimable.length > 0 ? (
				<ActionButton
					variant="primary"
					disabledReason={claimReason(claimable[0]?.record.recipient ?? batch.recipient)}
					onClick={() => void bridge.claimMain()}
				>
					{counted(claimable.length, "Claim 1 note", "Claim N notes")}
				</ActionButton>
			) : null}
			{open.length > 0 ? (
				<ActionButton
					variant={claimable.length > 0 ? "secondary" : "primary"}
					disabledReason={claiming ? CLAIM_OUT : undefined}
					onClick={() => void bridge.sendRest()}
				>
					{counted(open.length, "Send the 1 note left", "Send the N notes left")}
				</ActionButton>
			) : null}
		</div>
	)
}

/**
 * A bridge of several notes that did not all go through: each note read-only in its state, then the
 * actions on every note of one kind at once. An unconfirmed note gets its own Check again and Send
 * again, behind the worst case of sending twice; it never holds back a claim or Send the rest, which
 * takes verified-open notes only.
 */
export function BatchFailure({ batch, failure }: { batch: BatchRun; failure: Failure | null }) {
	const { bridge } = useApp()
	const say = usePageMessage()
	const withheld = unattributed(batch.picks, failure)
	const stopped = useSignerVerdict().verdict !== null
	const held = stopped ? heldNotesLine(batch.picks, withheld) : ""
	// The verdict keeps what is unconfirmed about a note, and drops only the warning that goes with its Send again.
	const unsure = batch.picks.some((p) => pickActions(p, withheld).includes("retry"))
	// Each code a pick holds is said once, in its own words, unless the stop already says it.
	const said = PICK_SAYS.filter((code) => failure?.code !== code && batch.picks.some((p) => p.code === code))
	// A pick that holds the stop's transaction shows its hash; otherwise the stop does.
	const ownHash = batch.picks.some((p) => holdsStop(p, failure))
	return (
		<Callout tone="bad" title={batchTitle(batch, failure)} role="alert">
			{failure ? (
				<p data-testid="bridge-failure" data-code={failure.code}>
					{failure.code === "REVERTED" && !revertLeavesUnspent(batch.picks, failure) ? REVERTED_READ_SINCE : say(failure.code)}
				</p>
			) : null}
			{held ? (
				<p className="mt-1 font-semibold" data-testid="batch-held">
					{held}
				</p>
			) : null}
			{failure && !ownHash ? <MinedTx code={failure.code} hash={failure.l1TxHash} /> : null}
			<RevertLine reason={failure?.reason} />
			{said.map((code) => (
				<p key={code} className="mt-1">
					{messageOf(code)}
				</p>
			))}
			{unsure ? <p className="mt-1">{messageOf("UNCERTAIN")}</p> : null}
			{unsure && !stopped ? <p className="mt-1 font-semibold">{UNCERTAIN_WORST_CASE}</p> : null}
			<div className="mt-2">
				<PickRows picks={batch.picks} extra={(p) => <PickActions pick={p} batch={batch} withheld={withheld} stopped={stopped} />} />
			</div>
			<div className="mt-2" data-testid="batch-send-facts">
				<SendFacts sender={bridge.subject?.shown?.account ?? null} recipient={batch.recipient} />
			</div>
			<BatchActions batch={batch} withheld={withheld} stopped={stopped} />
		</Callout>
	)
}
