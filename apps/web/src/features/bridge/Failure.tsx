import { useApp } from "../../app/context"
import { type BatchPick, type BatchRun, claimOut, type Failure, type Offer, RESUBMITS, readyChunk } from "../../data/bridge-machine"
import { SPONSORED_CALLS_PER_TX } from "../../data/chunks"
import { messageOf, UNCERTAIN_WORST_CASE, type UiCode } from "../../data/errors"
import { pickActions } from "../../data/model"
import { ActionButton, Callout } from "../../ui"
import { RevertLine } from "../actions/shared"
import { SwitchNetwork } from "../connect/SwitchNetwork"
import { PickRows } from "./Picks"

export const TITLES: Partial<Record<UiCode, string>> = {
	UNCERTAIN: "We can't see your transaction yet",
	IN_FLIGHT: "Waiting for your Ethereum transaction",
	CONSUMED_ELSEWHERE: "This note was spent elsewhere",
	PROVE_TIMEOUT: "Proving took too long",
	CONTEXT_CHANGED: "Your wallet changed",
	REVERTED: "The Ethereum transaction reverted",
	CLAIM_REVERTED: "The claim reverted",
}

const BUTTONS: Record<Exclude<Offer, "none">, string> = {
	"prove-again": "Prove again",
	"send-again": "Send again",
	"prepare-again": "Start again",
	claim: "Claim again",
	"switch-chain": "Try again",
	"switch-account": "Try again",
}

/** Sends the attempt again, with `acceptUncertain` for Send again; the main form passes its own. */
type Resubmit = (acceptUncertain: boolean) => void

/**
 * A stopped bridge: what happened, what was not sent, and the next step the failure allows. After
 * `UNCERTAIN` that is two: Check again reads the journal and the chain and sends nothing; Send again
 * passes `acceptUncertain`. With `batch`, each of its notes instead, as `BatchFailure` shows them.
 */
export function FailureCallout({ failure, batch, resubmit }: { failure: Failure | null; batch?: BatchRun | null; resubmit?: Resubmit }) {
	if (batch) return <BatchFailure batch={batch} failure={failure} />
	return failure ? <OneFailure failure={failure} resubmit={resubmit} /> : null
}

function OneFailure({ failure, resubmit }: { failure: Failure; resubmit?: Resubmit | undefined }) {
	const { bridge, aztecAccount } = useApp()
	const amount = bridge.subject?.amount ?? null
	const recipient = bridge.subject?.recipient ?? aztecAccount ?? ""
	const again: Resubmit = resubmit ?? ((acceptUncertain) => amount !== null && void bridge.submit(amount, recipient, acceptUncertain))
	const act = (offer: Offer) => {
		if (offer === "prepare-again") return bridge.restart()
		if (offer === "claim") return void bridge.claim()
		if (RESUBMITS.has(offer)) again(offer === "send-again")
	}
	const { offer } = failure
	return (
		<Callout tone="bad" title={TITLES[failure.code] ?? "The bridge stopped"} role="alert">
			<p data-testid="bridge-failure" data-code={failure.code}>
				{messageOf(failure.code)}
			</p>
			<RevertLine reason={failure.reason} />
			{offer === "send-again" ? <p className="mt-1 font-semibold">{UNCERTAIN_WORST_CASE}</p> : null}
			{offer !== "none" ? (
				<div className="mt-2 flex flex-wrap gap-2">
					{offer === "send-again" ? <ActionButton onClick={() => void bridge.check()}>Check again</ActionButton> : null}
					{/* Before the send, the form above already carries the switch. */}
					{offer === "switch-chain" && failure.during !== "preparing" ? <SwitchNetwork variant="secondary" /> : null}
					<ActionButton variant="primary" onClick={() => act(offer)}>
						{BUTTONS[offer]}
					</ActionButton>
				</div>
			) : null}
		</Callout>
	)
}

const counted = (n: number, one: string, many: string) => (n === 1 ? one : many.replace("N", String(n)))

function batchTitle(b: BatchRun, f: Failure | null): string {
	if (f) return TITLES[f.code] ?? "The bridge stopped"
	if (b.picks.every((p) => p.state === "bridged" || p.state === "claimed")) return "Every note went through; check again before claiming"
	return b.picks.every((p) => p.state === "open") ? "Nothing was sent" : "Not every note went through"
}

const CLAIM_OUT = "Wait until the claim settles."

/**
 * An unconfirmed pick's own two: Check again reads only; Send again resends it alone, as a single
 * bridge, and waits while a claim of the batch is out, whose answer its own screen would drop.
 */
function PickActions({ pick, claiming }: { pick: BatchPick; claiming: boolean }) {
	const { bridge } = useApp()
	const actions = pickActions(pick)
	if (!actions.includes("check")) return null
	return (
		<div className="flex flex-wrap gap-2">
			<ActionButton onClick={() => void bridge.checkPick(pick)}>Check again</ActionButton>
			{actions.includes("retry") ? (
				<ActionButton
					variant="primary"
					disabledReason={claiming ? CLAIM_OUT : undefined}
					onClick={() => void bridge.retryPick(pick)}
				>
					Send again
				</ActionButton>
			) : null}
		</div>
	)
}

/** The actions on every note of one kind at once. Send the rest waits while a claim of the batch is out, as the driver does. */
function BatchActions({ batch }: { batch: BatchRun }) {
	const { bridge } = useApp()
	const claimable = batch.running ? [] : readyChunk(batch.picks, SPONSORED_CALLS_PER_TX)
	const open = batch.running ? [] : batch.picks.filter((p) => pickActions(p).includes("send-rest"))
	const claiming = claimOut(batch)
	if (claimable.length === 0 && open.length === 0) return null
	return (
		<div className="mt-2 flex flex-wrap gap-2" data-testid="batch-actions">
			{claimable.length > 0 ? (
				<ActionButton variant="primary" onClick={() => void bridge.claimMain()}>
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
 * A bridge of several notes that did not all go through: each note read-only in its state, then the
 * actions on every note of one kind at once. An unconfirmed note gets its own Check again and Send
 * again, behind the worst case of sending twice; it never holds back a claim or Send the rest, which
 * takes verified-open notes only.
 */
export function BatchFailure({ batch, failure }: { batch: BatchRun; failure: Failure | null }) {
	const unsure = batch.picks.some((p) => pickActions(p).includes("retry"))
	return (
		<Callout tone="bad" title={batchTitle(batch, failure)} role="alert">
			{failure ? (
				<p data-testid="bridge-failure" data-code={failure.code}>
					{messageOf(failure.code)}
				</p>
			) : null}
			<RevertLine reason={failure?.reason} />
			{unsure ? (
				<>
					<p className="mt-1">{messageOf("UNCERTAIN")}</p>
					<p className="mt-1 font-semibold">{UNCERTAIN_WORST_CASE}</p>
				</>
			) : null}
			<div className="mt-2">
				<PickRows picks={batch.picks} extra={(p) => <PickActions pick={p} claiming={claimOut(batch)} />} />
			</div>
			<BatchActions batch={batch} />
		</Callout>
	)
}
