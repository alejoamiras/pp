import type { Address } from "viem"
import { useApp, usePageMessage } from "../../app/context"
import { type BatchPick, type BatchRun, claimOut, type Failure, halted, holdsStop, readyChunk } from "../../data/bridge-machine"
import { CLAIMS_PER_TX } from "../../target"
import { messageOf, UNCERTAIN_WORST_CASE, type UiCode } from "../../data/errors"
import { pickActions, unattributed } from "../../data/model"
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
	IN_FLIGHT: "Waiting for your Ethereum transaction",
	CONSUMED_ELSEWHERE: "This note was spent elsewhere",
	PROVE_TIMEOUT: "Proving took too long",
	CONTEXT_CHANGED: "Your wallet changed",
	REVERTED: "The Ethereum transaction reverted",
	CLAIM_REVERTED: "The claim reverted",
}

/** The hash of a transaction that went through, its result unread, so the user can look it up. */
function MinedTx({ code, hash }: { code: UiCode | undefined; hash: string | null | undefined }) {
	return code === "MINED_UNREAD" && hash ? <p className="mt-1 w-full font-mono text-xs break-all">{hash}</p> : null
}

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
	const s = bridge.subject
	return (
		<Callout tone="bad" title={TITLES[failure.code] ?? "The bridge stopped"} role="alert">
			<p data-testid="bridge-failure" data-code={failure.code}>
				{say(failure.code)}
			</p>
			<MinedTx code={failure.code} hash={failure.l1TxHash} />
			<RevertLine reason={failure.reason} />
			{actions.includes("send-again") ? <p className="mt-1 font-semibold">{UNCERTAIN_WORST_CASE}</p> : null}
			{resendFacts && actions.some((a) => RESENDS.has(a)) ? (
				<div className="mt-2" data-testid="resend-facts">
					<SendFacts amount={s?.amount ?? null} sender={s?.shown?.account ?? null} recipient={s?.recipient ?? null} />
				</div>
			) : null}
			{primary || check ? (
				<div className="mt-2 flex flex-wrap gap-2">
					{check ? <ActionButton onClick={() => void bridge.check()}>Check again</ActionButton> : null}
					{actions.includes("switch-chain") ? <SwitchNetwork variant="secondary" /> : null}
					{primary ? <PrimaryAction action={primary[0]} label={primary[1]} onClick={() => act(primary[0])} /> : null}
				</div>
			) : null}
		</Callout>
	)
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

function batchTitle(b: BatchRun, f: Failure | null): string {
	if (f) return TITLES[f.code] ?? "The bridge stopped"
	if (b.picks.every((p) => p.state === "bridged" || p.state === "claimed")) return "Every note went through; check again before claiming"
	return b.picks.every((p) => p.state === "open") ? "Nothing was sent" : "Not every note went through"
}

const CLAIM_OUT = "Wait until the claim settles."

/** Why the screen's actions leave out a send for now: a claim of the batch is out, or a send of it runs. */
const sendWait = (batch: BatchRun) => (claimOut(batch) ? CLAIM_OUT : "Wait until the send in progress settles.")

/**
 * An unconfirmed pick's own two: Check again reads only; Send again resends it alone, as a single
 * bridge, while the screen's actions allow a retry: never beside a claim or a send of the batch,
 * whose answer its own screen would drop. A halted stop leaves Check again alone.
 */
function PickActions({ pick, batch, withheld, stopped }: { pick: BatchPick; batch: BatchRun; withheld: boolean; stopped: boolean }) {
	const { bridge } = useApp()
	const actions = pickActions(pick, withheld)
	if (!actions.includes("check")) return null
	return (
		<div className="flex flex-wrap gap-2">
			<MinedTx code={pick.code} hash={pick.l1TxHash} />
			<ActionButton onClick={() => void bridge.checkPick(pick)}>Check again</ActionButton>
			{actions.includes("retry") && !stopped ? (
				<ActionButton
					variant="primary"
					disabledReason={bridge.screen.actions.includes("retry") ? undefined : sendWait(batch)}
					onClick={() => void bridge.retryPick(pick)}
				>
					Send again
				</ActionButton>
			) : null}
		</div>
	)
}

/**
 * The actions on every note of one kind at once, as the screen's actions allow; Send the rest waits while a
 * claim is out. A halted stop leaves neither.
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
					{counted(open.length, "Send the 1 unsent note", "Send the N unsent notes")}
				</ActionButton>
			) : null}
		</div>
	)
}

/**
 * What a halted batch stopped, and where its notes stand, said only of the notes known to be so: one whose claim is out
 * or unread may be claimed already, and its row says so. A bridge's record may be this browser's or read back from the
 * chain, so the line rests on what holds for both.
 */
function haltedLine(picks: readonly BatchPick[], withheld: boolean): string {
	const unclaimed = picks.some((p) => p.state === "bridged" && (p.claim === "waiting" || p.claim === "ready"))
	return [
		"This page sends and claims nothing more of this bridge.",
		...(picks.some((p) => p.state === "open") ? ["Its notes marked Not sent stay in the pool."] : []),
		...(unclaimed ? ["Its bridged notes stay unclaimed, and can be picked up again from your Ethereum signature and the chain."] : []),
		...(picks.some((p) => pickActions(p, withheld).includes("check")) ? ["Check again only reads, and sends nothing."] : []),
	].join(" ")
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
	const stopped = halted(failure)
	// A halt keeps what is unconfirmed about a note, and drops only the warning that goes with its Send again.
	const unsure = batch.picks.some((p) => pickActions(p, withheld).includes("retry"))
	const unread = failure?.code !== "MINED_UNREAD" && batch.picks.some((p) => p.code === "MINED_UNREAD")
	// A pick that holds the stop's transaction shows its hash; otherwise the stop does.
	const ownHash = batch.picks.some((p) => holdsStop(p, failure))
	return (
		<Callout tone="bad" title={batchTitle(batch, failure)} role="alert">
			{failure ? (
				<p data-testid="bridge-failure" data-code={failure.code}>
					{say(failure.code)}
				</p>
			) : null}
			{stopped ? (
				<p className="mt-1 font-semibold" data-testid="batch-halted">
					{haltedLine(batch.picks, withheld)}
				</p>
			) : null}
			{failure && !ownHash ? <MinedTx code={failure.code} hash={failure.l1TxHash} /> : null}
			<RevertLine reason={failure?.reason} />
			{unread ? <p className="mt-1">{messageOf("MINED_UNREAD")}</p> : null}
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
