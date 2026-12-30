import { selectBridgeNotes } from "@pp/bridge-core/batch"
import { useEffect, useId, useRef, useState } from "react"
import { type Address, isAddressEqual } from "viem"
import { useApp, usePageMessage, usePageOffers, useSignerVerdict } from "../../app/context"
import { type Live, useLive } from "../../app/live"
import { useBridgeable } from "../../app/useBridgeable"
import type { BridgeSubject, Preview } from "../../app/useBridgeFlow"
import type { PoolNoteView } from "../../data/stack-types"
import type { Bridgeable } from "../../data/bridge-driver"
import type { BridgeMachine } from "../../data/bridge-machine"
import {
	exitNeedsSpendWallet,
	labelSpendsOf,
	offersPrivateExits,
	offersRagequit,
	ragequitNeedsSpendWallet,
	sendNeedsSpendWallet,
} from "../../data/capabilities"
import type { LabelSpends } from "../../data/labels"
import { chainName } from "../../data/chain"
import { codeOf, messageOf, pageMessageOf, type UiCode } from "../../data/errors"
import { bridgeView } from "../../data/model"
import { inputPrompt, parseAmount } from "../../data/parse"
import { ActionButton, Amount, Bone, Callout, Facts, Field, LabelChip, plainAmount, shortHex } from "../../ui"
import { OwnerTag } from "../connect/OwnerTag"
import { FailureCallout, SendFacts } from "./Failure"
import { signerReason } from "./SignerStop"

/** The account a bridge sends from: the local demo's dev account once chosen, else the wallet's selected one. */
export const senderOf = (live: Live, demo: Address | undefined): Address | null => (live.demo && demo ? demo : live.account)

/** The preflight's two parts, one after the other: the recipient check, then the proving files' first load. */
const PREFLIGHT_WAIT = {
	recipient: "Checking the recipient…",
	files: "Loading the proving files; the first time this can take a minute or two…",
}

/** What the running preflight is doing, said beside a busy mark; `undefined` outside a preflight. */
const preflightWait = (m: BridgeMachine): string | undefined =>
	m.phase === "preflight" ? (m.warming ? PREFLIGHT_WAIT.files : PREFLIGHT_WAIT.recipient) : undefined

/** Why Submit is closed, first cause first; `undefined` when it is open. A missing amount is the button's prompt, not a reason. */
function submitBlock(live: Live, sender: Address | null, m: BridgeMachine, chainId: number, recipient: string | null): string | undefined {
	if (!recipient) return messageOf("AZTEC_NOT_CONNECTED")
	if (sender === null) return messageOf("NO_SENDER")
	if (live.chainId !== chainId) return messageOf("CHAIN_MISMATCH")
	if (live.owner !== null && isAddressEqual(sender, live.owner)) return "Switch your Ethereum wallet to a separate account first."
	const waiting = preflightWait(m)
	if (waiting) return waiting
	// A live form after a stop waits for no check: the driver runs a stale or missing one itself.
	return m.phase === "ready" || m.phase === "failed" ? undefined : "Waiting for the recipient check."
}

/** Preflight runs on its own once a recipient is connected, and again after any change voids it. */
function useAutoPreflight(m: BridgeMachine, recipient: string | null, epoch: number | null) {
	const { bridge } = useApp()
	const { preflight, invalidate, restart, checkedFor } = bridge
	useEffect(() => {
		if (m.step === "preparing" && m.phase === "idle" && m.failure === null && recipient && epoch !== null) preflight(recipient)
	}, [m.step, m.phase, m.failure, recipient, epoch, preflight])
	useEffect(() => {
		const b = m.binding
		const asked = checkedFor()
		if (b && (b.recipient !== recipient || b.epoch !== epoch)) invalidate()
		// A check still running, or failed, for another account precedes any Submit, so nothing was sent: start over.
		else if (m.attempt === null && asked !== null && asked !== recipient && (m.phase === "preflight" || m.failure !== null)) restart()
	}, [m.binding, m.attempt, m.phase, m.failure, recipient, epoch, invalidate, restart, checkedFor])
}

/** With no dev account to send from, the bridge's sender is a second wallet account, which needs ETH of its own. */
function SenderPaysGas() {
	const { source } = useApp()
	return (
		<>
			That account sends the bridge's Ethereum transaction and pays its gas, so it needs its own ETH on{" "}
			{chainName(source.deployment.chainId)}.
		</>
	)
}

/** Says who signs the spend; a local-stack build may offer its dev account in place of a second wallet account. */
function SenderCheck({ now, sender }: { now: Live; sender: Address | null }) {
	const { source, live } = useApp()
	const say = usePageMessage()
	const demo = source.l1.demo
	const [refused, setRefused] = useState<UiCode | null>(null)
	const mounted = useRef(true)
	useEffect(() => {
		mounted.current = true
		return () => {
			mounted.current = false
		}
	}, [])
	if (now.demo && demo)
		return (
			<Callout tone="neutral" role="status">
				<span data-testid="demo-sender">Local demo: signed by the dev account {demo.address}, no wallet</span>
			</Callout>
		)
	if (sender === null || now.owner === null || !isAddressEqual(sender, now.owner))
		return demo ? null : (
			<p className="text-xs text-ink-3">
				<SenderPaysGas />
			</p>
		)
	// The check answers later: a choice the owner, the account or this form no longer stands behind is dropped.
	const chooseDemo = () => {
		const at = live.get()
		const still = () => mounted.current && live.get().owner === at.owner && live.get().account === at.account
		void demo?.ready().then(
			() => still() && live.set({ demo: true }),
			(err: unknown) => still() && setRefused(codeOf(err) ?? "RPC_FAILED"),
		)
	}
	return (
		<Callout tone="attn" title="Switch to a separate Ethereum account" role="status">
			{messageOf("SENDER_IS_OWNER")} The page waits for your wallet to switch.
			{demo ? (
				<span className="mt-2 flex flex-wrap items-center gap-2">
					<ActionButton onClick={chooseDemo}>Send from the local dev account</ActionButton>
					{refused ? <span>{say(refused)}</span> : null}
				</span>
			) : (
				<span className="mt-2 block">
					<SenderPaysGas />
				</span>
			)}
		</Callout>
	)
}

/** What both live forms share: the recipient check, the sender, why Submit is closed, and the live recipient Submit uses. */
function useFormGate() {
	const { bridge, live, source, aztecAccount: recipient, refusal } = useApp()
	const page = usePageOffers()
	const now = useLive(live)
	const m = bridge.machine
	useAutoPreflight(m, recipient, now.epoch)
	const claim = refusal("claim")
	const sender = senderOf(now, source.l1.demo?.address)
	const signer = signerReason(useSignerVerdict().verdict)
	const block =
		signer ?? (claim !== null ? pageMessageOf(claim, page) : submitBlock(now, sender, m, source.deployment.chainId, recipient))
	// The preflight's reason is a wait, so it shows with the page's busy mark rather than as plain text under the button.
	const busy = block !== undefined && block === preflightWait(m)
	return { m, now, sender, block, busy, recipient, actions: bridge.screen.actions, lastNotice: bridgeView(m, page).log.at(-1) }
}

type Gate = ReturnType<typeof useFormGate>

/** What a spend from a label needs beyond the label on a build whose wallet builds it. */
const SPEND_WALLET = "a wallet that builds spend requests and the account added to it for the bridge"

/** How bridged funds go back to Ethereum on a build that offers at least one way out from a label, and what it takes. */
function wayBack(d: Parameters<typeof offersRagequit>[0] & Parameters<typeof offersPrivateExits>[0]): string {
	const ways = [...(offersPrivateExits(d) ? ["Withdraw to Ethereum"] : []), ...(offersRagequit(d) ? ["ragequit"] : [])]
	const sealed = exitNeedsSpendWallet(d) || ragequitNeedsSpendWallet(d)
	if (ways.length === 1) return `only by ${ways[0]}, from their label${sealed ? `, which needs ${SPEND_WALLET}` : ""}`
	return `only from their label, by ${ways.join(" or by ")}${sealed ? `, each of which needs ${SPEND_WALLET}` : ""}`
}

/** The spends of bridged funds the build refuses, Send and Unshield, by the verbs the warning uses. */
const refusedSpends = (s: LabelSpends): string[] => [...(s.send ? [] : ["send"]), ...(s.unshield ? [] : ["unshield"])]

/**
 * What the page can't do with bridged funds, said before the spend: with no way out from a label, move them back to
 * Ethereum; where it refuses Send or Unshield, those too, and with a way out, that the label's withdrawal or ragequit
 * is their only way back and, where the wallet builds it, what that takes, which a Send it offers there takes too.
 * Nothing where it offers the ragequit, Send and Unshield.
 */
function NoWayBack() {
	const { deployment } = useApp().source
	const refused = refusedSpends(labelSpendsOf(deployment))
	if (offersRagequit(deployment) || offersPrivateExits(deployment)) {
		if (refused.length === 0) return null
		return (
			<Callout tone="attn" title="Bridged funds leave only from their label">
				<span data-testid="no-way-back">
					This page can't {refused.length > 1 ? "send bridged funds or unshield them" : `${refused[0]} bridged funds`}. They go
					back to Ethereum {wayBack(deployment)}.{sendNeedsSpendWallet(deployment) ? " Sending privately needs the same." : ""}
				</span>
			</Callout>
		)
	}
	return (
		<Callout tone="attn" title="Bridged funds stay on Aztec">
			<span data-testid="no-way-back">
				This page can't move funds from Aztec back to Ethereum
				{refused.length > 0 ? `, ${refused.map((v) => `${v} them`).join(" or ")}` : ""}. Once bridged, they stay in your Aztec
				wallet.
			</span>
		</Callout>
	)
}

/** A stop the form is live after, with only the live actions the screen allows, then the last notice and Submit. */
function SubmitArea({ gate, prompt, onSubmit }: { gate: Gate; prompt: string | undefined; onSubmit(): void }) {
	const { m, block, busy, actions, lastNotice } = gate
	const waitId = useId()
	return (
		<>
			<NoWayBack />
			{m.failure ? <FailureCallout failure={m.failure} actions={actions} /> : null}
			{lastNotice ? (
				<Callout tone="attn" role="status">
					{lastNotice}
				</Callout>
			) : null}
			{busy ? (
				<Callout tone="wait" busy role="status">
					<span id={waitId}>{block}</span>
				</Callout>
			) : null}
			<ActionButton
				variant="primary"
				disabledReason={block}
				sharedReasonId={busy ? waitId : undefined}
				prompt={prompt}
				onClick={onSubmit}
			>
				Bridge to Aztec
			</ActionButton>
		</>
	)
}

export function BridgeForm({ note }: { note: PoolNoteView }) {
	const { bridge, source } = useApp()
	const gate = useFormGate()
	const { now, sender, recipient } = gate
	const { decimals, symbol } = source.deployment
	const [text, setText] = useState(() => (bridge.subject?.amount ? plainAmount(bridge.subject.amount, decimals) : ""))
	const parsed = parseAmount(text, decimals)
	const amount = parsed !== null && parsed > 0n && parsed <= note.value ? parsed : null
	return (
		<div className="grid gap-4" data-testid="bridge-form" data-phase={gate.m.phase}>
			<Field
				label={`Amount to bridge (${symbol})`}
				inputMode="decimal"
				value={text}
				onValue={setText}
				error={text !== "" && amount === null ? messageOf("AMOUNT_INVALID") : undefined}
				hint="What is left of the note stays in the pool under the same label."
				aside={<ActionButton onClick={() => setText(plainAmount(note.value, decimals))}>Whole note</ActionButton>}
			/>
			<SenderCheck now={now} sender={sender} />
			<Facts
				wide
				facts={[
					{ key: "label", term: "Label", value: <LabelChip label={note.label} /> },
					{
						key: "change",
						term: "Stays in the pool",
						value: <Amount exact value={note.value - (amount ?? 0n)} decimals={decimals} symbol={symbol} />,
					},
					{ key: "from", term: "Sent from (Ethereum)", value: sender ? shortHex(sender) : "—", mono: true },
					{ key: "to", term: "Into (Aztec)", value: recipient ? <OwnerTag address={recipient} /> : "—" },
				]}
			/>
			<SubmitArea
				gate={gate}
				prompt={inputPrompt(text, amount !== null, "amount")}
				onSubmit={() => amount !== null && recipient && void bridge.submit(amount, recipient)}
			/>
		</div>
	)
}

/** "Bridge at most X (up to N notes)": the most one bridge carries now, by the rule Submit picks with. */
export function BridgeableFigure({ figure }: { figure: Pick<Bridgeable, "max" | "maxBatch"> }) {
	const { source } = useApp()
	const { decimals, symbol } = source.deployment
	const upTo = figure.maxBatch === 1 ? "one note at a time" : `up to ${figure.maxBatch} notes`
	return <span data-testid="bridgeable">{`Bridge at most ${plainAmount(figure.max, decimals)} ${symbol} (${upTo})`}</span>
}

/** What a selection leaves in the pool: the last pick's change, under that note's label. */
function changeOf(preview: Preview): { value: bigint; label: bigint } | null {
	const last = preview.picks.at(-1)
	const note = last && preview.notes.find((n) => n.commitment === last.note)
	return last && note ? { value: note.value - last.amount, label: note.label } : null
}

/**
 * Each note the typed amount spends, by the selection Submit re-runs before any note is held: its label,
 * what it takes, and what stays in the pool under that label.
 */
function Spends({ preview }: { preview: Preview }) {
	const { source } = useApp()
	const { decimals, symbol } = source.deployment
	const exact = (value: bigint) => `${plainAmount(value, decimals)} ${symbol}`
	return (
		<ul className="grid gap-1.5" aria-label="Notes this bridge spends" data-testid="spends">
			{preview.picks.map((p) => {
				const note = preview.notes.find((n) => n.commitment === p.note)
				const change = note ? note.value - p.amount : 0n
				return (
					<li
						key={p.note.toString()}
						data-testid="spend"
						data-note={p.note.toString()}
						className="flex flex-wrap items-center justify-between gap-2 rounded-row border border-edge bg-glass-2 px-3 py-2"
					>
						{note ? <LabelChip label={note.label} /> : <span className="text-meta text-ink-3">Pool note</span>}
						<span className="grid justify-items-end">
							<span className="font-bold tabular-nums [overflow-wrap:anywhere]" data-testid="spend-amount">
								{exact(p.amount)}
							</span>
							<span className="text-xs text-ink-3" data-testid="spend-change">
								{change > 0n ? `${exact(change)} stays in the pool under this label` : "The whole note"}
							</span>
						</span>
					</li>
				)
			})}
		</ul>
	)
}

/** Said before the send whenever one transaction carries several notes, since that links them in public. */
function Linkage({ preview }: { preview: Preview }) {
	const { source } = useApp()
	const change = changeOf(preview)
	return (
		<Callout tone="attn" role="status">
			<span data-testid="linkage">
				These {preview.picks.length} notes go in one Ethereum transaction, which shows publicly that they belong together.
				{change && change.value > 0n ? (
					<>
						{" "}
						{plainAmount(change.value, source.deployment.decimals)} {source.deployment.symbol} stays in the pool under{" "}
						<LabelChip label={change.label} />.
					</>
				) : null}
			</span>
		</Callout>
	)
}

/** The selection the form shows for `text`: its picks once they cover it, and whether it is over the figure. */
function usePreview(text: string): { amount: bigint | null; preview: Preview | null; over: boolean; figure?: Bridgeable } {
	const { source } = useApp()
	const figure = useBridgeable().data
	const parsed = parseAmount(text, source.deployment.decimals)
	const amount = parsed !== null && parsed > 0n ? parsed : null
	const selection = figure && amount !== null ? selectBridgeNotes(figure.input, amount) : null
	const preview = selection?.ok && figure ? { picks: selection.picks, notes: figure.input.notes } : null
	const over = selection?.ok === false && selection.code === "OVER_BRIDGEABLE"
	return { amount, preview, over, ...(figure ? { figure } : {}) }
}

/** Submit stays closed while the figure loads. */
const mainGate = (gate: Gate, loaded: boolean): Gate => ({ ...gate, block: gate.block ?? (loaded ? undefined : "Reading your notes…") })

/** The live main form: an amount up to the figure and the connected recipient; the page picks the notes. */
export function MainForm() {
	const { bridge, source } = useApp()
	const gate = useFormGate()
	const { decimals, symbol } = source.deployment
	const [text, setText] = useState(() => (bridge.subject?.amount ? plainAmount(bridge.subject.amount, decimals) : ""))
	const { amount, preview, over, figure } = usePreview(text)
	const send = () => {
		if (amount !== null && preview && gate.recipient) void bridge.submitMain(amount, gate.recipient, preview)
	}
	return (
		<div className="grid gap-4" data-testid="bridge-form" data-phase={gate.m.phase}>
			<Field
				label={`Amount to bridge (${symbol})`}
				inputMode="decimal"
				value={text}
				onValue={setText}
				error={over ? messageOf("OVER_BRIDGEABLE") : undefined}
				hint={figure ? <BridgeableFigure figure={figure} /> : <Bone className="h-3 w-56" />}
				aside={figure ? <ActionButton onClick={() => setText(plainAmount(figure.max, decimals))}>At most</ActionButton> : null}
			/>
			<SenderCheck now={gate.now} sender={gate.sender} />
			<Facts
				wide
				facts={[
					{ key: "from", term: "Sent from (Ethereum)", value: gate.sender ? shortHex(gate.sender) : "—", mono: true },
					{ key: "to", term: "Into (Aztec)", value: gate.recipient ? <OwnerTag address={gate.recipient} /> : "—" },
				]}
			/>
			{preview ? <Spends preview={preview} /> : null}
			{preview && preview.picks.length > 1 ? <Linkage preview={preview} /> : null}
			<SubmitArea
				gate={mainGate(gate, figure !== undefined)}
				prompt={inputPrompt(text, preview !== null, "amount")}
				onSubmit={send}
			/>
		</div>
	)
}

/** What Submit froze: its amount, and its picks with the notes they spend. */
function snapshotOf(s: BridgeSubject | null): { amount: bigint | null; preview: Preview | null } {
	const amount = s?.amount ?? null
	if (s?.picks && s.picked) return { amount, preview: { picks: s.picks, notes: s.picked } }
	const one = s?.note && amount !== null ? { picks: [{ note: s.note.commitment, amount }], notes: [s.note] } : null
	return { amount, preview: one }
}

/**
 * Either form, frozen on what Submit froze while its notes are picked or after a stop before any send:
 * read-only, it shows only the subject, which a resend binds unless its stop names an earlier attempt,
 * and the only buttons are the stop's own. A stop's last notice shows beside it, so a refused resend says why.
 */
export function FrozenForm() {
	const { bridge, source } = useApp()
	const page = usePageOffers()
	const { subject, machine: m, screen } = bridge
	const { decimals, symbol } = source.deployment
	const { amount, preview } = snapshotOf(subject)
	const stopped = screen.mode === "frozen" && screen.view === "failure"
	const lastNotice = stopped ? bridgeView(m, page).log.at(-1) : undefined
	return (
		<div className="grid gap-4" data-testid="bridge-form" data-phase={m.phase}>
			<Field
				label={`Amount to bridge (${symbol})`}
				value={amount === null ? "" : plainAmount(amount, decimals)}
				onValue={() => {}}
				readOnly
			/>
			<SendFacts sender={subject?.shown?.account ?? null} recipient={subject?.recipient ?? null} />
			{preview ? <Spends preview={preview} /> : null}
			{preview && preview.picks.length > 1 ? <Linkage preview={preview} /> : null}
			{stopped ? (
				<FailureCallout failure={m.failure} actions={screen.actions} />
			) : (
				<ActionButton variant="primary" disabledReason="Picking the notes…">
					Bridge to Aztec
				</ActionButton>
			)}
			{lastNotice ? (
				<Callout tone="attn" role="status">
					{lastNotice}
				</Callout>
			) : null}
		</div>
	)
}
