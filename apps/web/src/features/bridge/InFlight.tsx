import { useApp, usePageOffers } from "../../app/context"
import { awaitsWallet, type BatchRun, type BridgeMachine, pickAmount, readyChunk } from "../../data/bridge-machine"
import type { UiCode } from "../../data/errors"
import { CLAIMS_PER_TX } from "../../target"
import { type BatchStage, batchStage, batchSteps, bridgeView } from "../../data/model"
import { parseAztecAddress } from "../../data/parse"
import {
	ActionButton,
	Amount,
	Callout,
	type CrossingState,
	Facts,
	LabelChip,
	LabelCrossing,
	plainAmount,
	Stepper,
	type Tone,
} from "../../ui"
import { OwnerTag } from "../connect/OwnerTag"
import { WrongNetwork } from "../connect/SwitchNetwork"
import { FailureCallout } from "./Failure"
import { NoticeLog } from "./NoticeLog"
import { PickRow, PickRows, usePickLabels } from "./Picks"
import { useClaimReason } from "./reasons"

const PREPARED = "Checking the proof against the chain"

const NOW: Record<string, { title: string; body: string }> = {
	// The run may still send nothing (the chain shows the note bridged, or a wallet changed), so neither caption promises a send.
	prepared: { title: PREPARED, body: "Any transaction this run still sends needs your Ethereum wallet's approval." },
	submitted: { title: "Sent: waiting for the Ethereum transaction to be mined", body: "Nothing to do; this takes a block or two." },
	mined: { title: "Mined: waiting for Aztec to include the message", body: "Nothing to do; it follows Aztec's blocks (chain time)." },
	claiming: { title: "Approve the claim in your Aztec wallet", body: "It asks for one transaction; the fee is sponsored." },
}

/** Submitted, before the wallet answered with a hash: nothing is known to have gone out. */
const WALLET_NOW = {
	title: "Your Ethereum wallet has the bridge",
	body: "Approve or decline it there. Until it answers, the page has no transaction from it.",
}

/** The same, for an attempt the local dev account sends, which asks no one. */
const DEV_NOW = {
	title: "The local dev account is sending the bridge",
	body: "Nothing to approve. Until it answers, the page has no transaction from it.",
}

const walletNow = (m: BridgeMachine) => (m.attempt?.demo || m.batch?.demo ? DEV_NOW : WALLET_NOW)

/** Prepared, for an attempt the local dev account sends. */
const DEV_PREPARED = { title: PREPARED, body: "Any transaction this run still sends comes from the local dev account." }

const nowOf = (m: BridgeMachine, step: string) =>
	awaitsWallet(m) ? walletNow(m) : step === "prepared" && m.attempt?.demo ? DEV_PREPARED : NOW[step]

function crossing(m: BridgeMachine): CrossingState {
	if (m.step === "claimed") return "arrived"
	return m.failure ? "stopped" : "moving"
}

/** What is happening now and whether it needs the user. */
function NowPanel({ m }: { m: BridgeMachine }) {
	const step = m.step as string
	if (m.phase === "pending") return <PendingClaim />
	const now = nowOf(m, step)
	if (!now) return null
	return (
		<Callout tone="wait" busy role="status" title={now.title}>
			{now.body}
			{/* A known hash is shown while it waits: the page sends nothing more for this note. */}
			{step === "submitted" && m.l1TxHash ? (
				<p className="mt-1 font-mono text-xs break-all" data-testid="pending-tx">
					{m.l1TxHash}
				</p>
			) : null}
		</Callout>
	)
}

/** The claim request, spelled out before the wallet asks. */
function NextYou() {
	const { bridge, source } = useApp()
	const claimReason = useClaimReason()
	const { note, recipient } = bridge.subject ?? { note: null, recipient: null }
	// An adopted earlier record claims its own amount, whatever Submit typed.
	const amount = bridge.machine.record?.amount ?? bridge.subject?.amount ?? null
	// The claim sends from the record's recipient, which can be any of the wallet's accounts.
	const into = bridge.machine.record?.recipient ?? bridge.machine.attempt?.recipient ?? (recipient ? parseAztecAddress(recipient) : null)
	return (
		<div className="grid gap-3">
			<Callout tone="attn" eyebrow="Next, you" title="Your Aztec wallet will ask you to approve one transaction">
				<Facts
					wide
					facts={[
						{
							key: "claim",
							term: "Claim",
							value:
								amount === null ? (
									"—"
								) : (
									<Amount exact value={amount} decimals={source.deployment.decimals} symbol={source.deployment.symbol} />
								),
						},
						{ key: "into", term: "Into", value: into ? <OwnerTag address={into} /> : "—" },
						{ key: "label", term: "Label", value: note ? <LabelChip label={note.label} /> : "—" },
						{ key: "fee", term: "Fee", value: "Sponsored" },
					]}
				/>
			</Callout>
			<ActionButton
				variant="primary"
				disabledReason={claimReason(bridge.machine.record?.recipient)}
				onClick={() => void bridge.claim()}
			>
				Claim on Aztec
			</ActionButton>
		</div>
	)
}

const PROOF_BADGE: Record<"done" | "proving" | "queued", { text: string; tone: Tone }> = {
	done: { text: "Proved", tone: "ok" },
	proving: { text: "Proving", tone: "wait" },
	queued: { text: "Queued", tone: "neutral" },
}

/** The run's proofs, one after another, each note with its proof's place. Static text, so it holds while a proof blocks the page. */
function BatchProving({ batch, proving }: { batch: BatchRun; proving: boolean }) {
	const run = batch.picks.filter((p) => p.state === "picked")
	const i = Math.min(batch.proved + 1, batch.of)
	const place = (k: number) => (k < batch.proved ? "done" : k === batch.proved && proving ? "proving" : "queued")
	return (
		<div className="grid gap-3" data-testid="proving">
			<Callout tone="wait" busy role="status" title={proving ? `Proving ${i} of ${batch.of}` : "Preparing the proofs"}>
				<p>Each proof takes about 10 s, and the page may pause while it runs. Do not reload.</p>
				<p className="mt-1">
					{batch.demo
						? "Nothing is sent yet; the local dev account sends after the last proof."
						: "Nothing is sent yet; your Ethereum wallet asks after the last proof."}
				</p>
			</Callout>
			<ul className="grid gap-2" aria-label="Proofs">
				{run.map((p, k) => (
					<PickRow key={p.note.toString()} pick={p} badge={PROOF_BADGE[place(k)]} />
				))}
			</ul>
		</div>
	)
}

/**
 * The claim request, spelled out before the wallet asks: the wallet shows neither the amounts nor
 * the bridge, so this is the only place to check what it signs, and each amount is the record's,
 * which the claim mints, in full. `action` adds its button; a stopped batch offers the claim beside
 * its other actions instead.
 */
function ClaimCard({ batch, action }: { batch: BatchRun; action: boolean }) {
	const { bridge, source } = useApp()
	const claimReason = useClaimReason()
	const labelOf = usePickLabels()
	const { decimals, symbol } = source.deployment
	const exact = (value: bigint) => `${plainAmount(value, decimals)} ${symbol}`
	const chunk = readyChunk(batch.picks, CLAIMS_PER_TX)
	const total = chunk.reduce((sum, p) => sum + pickAmount(p), 0n)
	const into = chunk[0]?.record.recipient ?? batch.recipient
	return (
		<div className="grid gap-3" data-testid="claim-card">
			<Callout tone="attn" eyebrow="Next, you" title="Your Aztec wallet will ask you to approve one transaction">
				{chunk.length < batch.picks.length ? (
					<p className="mb-2">
						It claims {chunk.length} of {batch.picks.length} notes.
					</p>
				) : null}
				<Facts
					wide
					facts={[
						{
							key: "total",
							term: "Total",
							value: <span className="font-bold tabular-nums [overflow-wrap:anywhere]">{exact(total)}</span>,
						},
						{ key: "into", term: "Into", value: <OwnerTag address={into} /> },
					]}
				/>
				<ul className="my-2 grid gap-1.5" aria-label="Claimed notes" data-testid="claim-notes">
					{chunk.map((p) => {
						const label = labelOf(p.note)
						return (
							<li key={p.note.toString()} className="flex flex-wrap items-center justify-between gap-2">
								{label !== undefined ? <LabelChip label={label} /> : <span>Pool note</span>}
								<span className="font-bold tabular-nums [overflow-wrap:anywhere]">{exact(pickAmount(p))}</span>
							</li>
						)
					})}
				</ul>
				<Facts facts={[{ key: "fee", term: "Fee", value: "Sponsored" }]} />
				<p className="mt-2 font-semibold">Your Aztec wallet does not show these amounts: check them here.</p>
			</Callout>
			{action ? (
				<ActionButton variant="primary" disabledReason={claimReason(into)} onClick={() => void bridge.claimMain()}>
					Claim on Aztec
				</ActionButton>
			) : null}
		</div>
	)
}

const BATCH_NOW: Partial<Record<BatchStage, { title: string; body: string }>> = {
	waiting: { title: "Mined: waiting for Aztec to include the messages", body: "Nothing to do; it follows Aztec's blocks (chain time)." },
	claiming: {
		title: "Approve the claim in your Aztec wallet",
		body: "It asks for one transaction for every note; the fee is sponsored.",
	},
}

function BatchSending({ m }: { m: BridgeMachine }) {
	if (awaitsWallet(m)) {
		const now = walletNow(m)
		return (
			<Callout tone="wait" busy role="status" title={now.title}>
				{now.body}
			</Callout>
		)
	}
	const sent = m.step === "submitted"
	return (
		<Callout
			tone="wait"
			busy
			role="status"
			title={sent ? "Sent: waiting for the Ethereum transaction to be mined" : "Checking the proofs against the chain"}
		>
			{/* The send leaves out a note the chain shows bridged by then, so no count of the picks is promised. */}
			{sent
				? "Nothing to do; this takes a block or two."
				: m.batch?.demo
					? "Any transaction this run still sends comes from the local dev account."
					: "Any transaction this run still sends needs your Ethereum wallet's approval."}
			{sent && m.l1TxHash ? (
				<p className="mt-1 font-mono text-xs break-all" data-testid="pending-tx">
					{m.l1TxHash}
				</p>
			) : null}
		</Callout>
	)
}

/** What a batch shows once its run settled, by its stage; `stopped` lists each note with its actions. */
function BatchSettled({ m, batch, stage }: { m: BridgeMachine; batch: BatchRun; stage: BatchStage }) {
	const { bridge, go } = useApp()
	const ready = readyChunk(batch.picks, CLAIMS_PER_TX).length > 0 && bridge.screen.actions.includes("claim")
	if (stage === "stopped")
		return (
			<>
				{ready ? <ClaimCard batch={batch} action={false} /> : null}
				<FailureCallout failure={m.failure} batch={batch} />
			</>
		)
	// While the screen offers no claim (the page's signer verdict stands), the notes show as they stand, and no card asks.
	if (stage === "claimable" && ready) {
		// The notes this claim leaves out keep their rows: claimed, still waiting on Aztec, or unread.
		const chunk = new Set(readyChunk(batch.picks, CLAIMS_PER_TX).map((p) => p.note))
		const rest = batch.picks.filter((p) => !chunk.has(p.note))
		return (
			<>
				<ClaimCard batch={batch} action />
				{rest.length > 0 ? <PickRows picks={rest} /> : null}
			</>
		)
	}
	const now = BATCH_NOW[stage]
	return (
		<>
			<PickRows picks={batch.picks} />
			{now ? (
				<Callout tone="wait" busy role="status" title={now.title}>
					{now.body}
				</Callout>
			) : null}
			{stage === "pending" ? <PendingClaim /> : null}
			{stage === "claimed" ? (
				<div className="grid justify-items-start gap-3">
					<Callout tone="ok" title="Claimed" role="status">
						The funds are on Aztec, each under its own label.
					</Callout>
					<ActionButton
						variant="primary"
						onClick={() => {
							bridge.close()
							go("home")
						}}
					>
						Back to balances
					</ActionButton>
				</div>
			) : null}
		</>
	)
}

/** A claim that may have gone out, one note's or a batch's: the page never sends it again. */
function PendingClaim() {
	return (
		<Callout tone="attn" title="Aztec has not included the claim yet" role="status">
			It stays pending, and the page will not send it again. Check your Aztec wallet's activity before doing anything else.
		</Callout>
	)
}

/** A bridge of several notes: every proof, one Ethereum transaction, then one claim, each note shown as it stands. */
export function BatchFlight() {
	const { bridge } = useApp()
	const page = usePageOffers()
	const m = bridge.machine
	const stage = batchStage(m)
	const batch = m.batch
	if (!batch || !stage) return null
	return (
		<div className="grid gap-4" data-testid="batch">
			<Stepper steps={batchSteps(m)} label="Bridge steps" />
			<NoticeLog lines={bridgeView(m, page).log} />
			{!batch.running && bridge.screen.actions.includes("claim") && readyChunk(batch.picks, CLAIMS_PER_TX).length > 0 ? (
				<WrongNetwork then="claim" />
			) : null}
			{stage === "proving" ? <BatchProving batch={batch} proving={m.phase === "proving"} /> : null}
			{stage === "sending" ? <BatchSending m={m} /> : null}
			{batch.running ? null : <BatchSettled m={m} batch={batch} stage={stage} />}
			{stage === "stopped" && batch.running ? <FailureCallout failure={m.failure} batch={batch} /> : null}
			{/* While proving, a reload only throws the proofs away, but the page asks not to: it may look frozen. */}
			{stage === "claimed" || stage === "proving" ? null : (
				<p className="text-center text-xs text-ink-3">
					Safe to close this tab: each note's bridge can be picked up again from your Ethereum signature and the chain.
				</p>
			)}
		</div>
	)
}

/** What a stop says of the note on its own, whenever it came. */
const NOTE_AT: Partial<Record<UiCode, string>> = {
	UNCERTAIN: "May have left the pool",
	REVERTED: "Still in the pool",
	// An earlier transaction for the note waits for its receipt.
	IN_FLIGHT: "Leaving the pool",
	MINED_UNREAD: "Sent from the pool",
	CONSUMED_ELSEWHERE: "Spent elsewhere",
	// The pool shows the note neither unspent nor spent: an exit under way, or a reading that missed it.
	NOTE_UNREAD: "State not known yet",
}

/** Where the note stands: only a transaction known to have mined without reverting sent it. */
export function fromNote(m: BridgeMachine): string {
	const f = m.failure
	if (f === null) return m.step === "prepared" || m.step === "submitted" ? "Leaving the pool" : "Sent from the pool"
	const said = NOTE_AT[f.code]
	if (said) return said
	// Before the wallet was asked, nothing of this attempt went out; after, only a receipt says it went.
	if (f.during === "preparing" || f.during === "prepared") return "Still in the pool"
	return f.during === "submitted" ? "May have left the pool" : "Sent from the pool"
}

export function InFlight() {
	const { bridge, go } = useApp()
	const m = bridge.machine
	const view = bridgeView(m, usePageOffers())
	const label = bridge.subject?.note?.label
	return (
		<div className="grid gap-4">
			{label !== undefined ? (
				<LabelCrossing
					label={label}
					state={crossing(m)}
					fromNote={fromNote(m)}
					toNote={m.step === "claimed" ? "Arrived on Aztec" : "Arrives when claimed"}
				/>
			) : null}
			<Stepper steps={view.steps} label="Bridge steps" />
			<NoticeLog lines={view.log} />
			{/* Claim refuses on another Ethereum network with only a notice, so the switch sits here. */}
			{m.step === "claimable" && bridge.screen.actions.includes("claim") ? <WrongNetwork then="claim" /> : null}
			{m.failure ? <FailureCallout failure={m.failure} actions={bridge.screen.actions} resendFacts /> : <NowPanel m={m} />}
			{!m.failure && bridge.screen.actions.includes("claim") ? <NextYou /> : null}
			{m.step === "claimed" ? (
				<div className="grid justify-items-start gap-3">
					<Callout tone="ok" title="Claimed" role="status">
						The funds are on Aztec under the same label.
					</Callout>
					<ActionButton
						variant="primary"
						onClick={() => {
							bridge.close()
							go("home")
						}}
					>
						Back to balances
					</ActionButton>
				</div>
			) : (
				<p className="text-center text-xs text-ink-3">
					Safe to close this tab: this bridge can be picked up again from your Ethereum signature and the chain.
				</p>
			)}
		</div>
	)
}
