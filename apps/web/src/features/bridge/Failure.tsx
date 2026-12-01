import { useApp } from "../../app/context"
import { type BatchPick, type BatchRun, claimOut, type Failure, readyChunk } from "../../data/bridge-machine"
import { SPONSORED_CALLS_PER_TX } from "../../data/chunks"
import { messageOf, UNCERTAIN_WORST_CASE, type UiCode } from "../../data/errors"
import { pickActions } from "../../data/model"
import type { ScreenAction } from "../../data/screen"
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

/** A stop's one primary button, from the screen's actions; Check again and the network switch sit beside it. */
const PRIMARY: readonly (readonly [ScreenAction, string])[] = [
	["send-again", "Send again"],
	["prove-again", "Prove again"],
	["try-again", "Try again"],
	["start-again", "Start again"],
	["claim", "Claim again"],
]

/**
 * A stopped bridge: what happened, what was not sent, and the buttons `actions` allows, each acting on
 * the frozen subject; on a live form only Start again, which acts on nothing frozen. After `UNCERTAIN`, Check again
 * reads the journal and the chain and sends nothing; Send again passes `acceptUncertain`. With
 * `batch`, each of its notes instead, as `BatchFailure` shows them.
 */
export function FailureCallout({
	failure,
	batch,
	actions = [],
}: {
	failure: Failure | null
	batch?: BatchRun | null
	actions?: readonly ScreenAction[]
}) {
	if (batch) return <BatchFailure batch={batch} failure={failure} />
	return failure ? <OneFailure failure={failure} actions={actions} /> : null
}

function OneFailure({ failure, actions }: { failure: Failure; actions: readonly ScreenAction[] }) {
	const { bridge } = useApp()
	const { amount = null, recipient = null } = bridge.subject ?? {}
	const act = (a: ScreenAction) => {
		if (a === "start-again") return bridge.restart()
		if (a === "claim") return void bridge.claim()
		if (amount !== null && recipient !== null) void bridge.submit(amount, recipient, a === "send-again")
	}
	const primary = PRIMARY.find(([a]) => actions.includes(a))
	const check = actions.includes("check")
	return (
		<Callout tone="bad" title={TITLES[failure.code] ?? "The bridge stopped"} role="alert">
			<p data-testid="bridge-failure" data-code={failure.code}>
				{messageOf(failure.code)}
			</p>
			<RevertLine reason={failure.reason} />
			{actions.includes("send-again") ? <p className="mt-1 font-semibold">{UNCERTAIN_WORST_CASE}</p> : null}
			{primary || check ? (
				<div className="mt-2 flex flex-wrap gap-2">
					{check ? <ActionButton onClick={() => void bridge.check()}>Check again</ActionButton> : null}
					{actions.includes("switch-chain") ? <SwitchNetwork variant="secondary" /> : null}
					{primary ? (
						<ActionButton variant="primary" onClick={() => act(primary[0])}>
							{primary[1]}
						</ActionButton>
					) : null}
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

/** Why the screen's actions leave out a send for now: a claim of the batch is out, or a send of it runs. */
const sendWait = (batch: BatchRun) => (claimOut(batch) ? CLAIM_OUT : "Wait until the send in progress settles.")

/**
 * An unconfirmed pick's own two: Check again reads only; Send again resends it alone, as a single
 * bridge, while the screen's actions allow a retry: never beside a claim or a send of the batch,
 * whose answer its own screen would drop.
 */
function PickActions({ pick, batch }: { pick: BatchPick; batch: BatchRun }) {
	const { bridge } = useApp()
	const actions = pickActions(pick)
	if (!actions.includes("check")) return null
	return (
		<div className="flex flex-wrap gap-2">
			<ActionButton onClick={() => void bridge.checkPick(pick)}>Check again</ActionButton>
			{actions.includes("retry") ? (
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

/** The actions on every note of one kind at once, as the screen's actions allow; Send the rest waits while a claim is out. */
function BatchActions({ batch }: { batch: BatchRun }) {
	const { bridge } = useApp()
	const allowed = bridge.screen.actions
	const claimable = allowed.includes("claim") ? readyChunk(batch.picks, SPONSORED_CALLS_PER_TX) : []
	const open = batch.running ? [] : batch.picks.filter((p) => pickActions(p).includes("send-rest"))
	const claiming = !allowed.includes("send-rest")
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
				<PickRows picks={batch.picks} extra={(p) => <PickActions pick={p} batch={batch} />} />
			</div>
			<BatchActions batch={batch} />
		</Callout>
	)
}
