import { useApp } from "../../app/context"
import { type BridgeMachine, pickAmount, RESUBMITS } from "../../data/bridge-machine"
import { batchStage, stoppedBeforeProof } from "../../data/model"
import type { Screen } from "../../data/screen"
import { ActionButton, Callout, LabelCrossing, Panel, plainAmount } from "../../ui"
import { WrongNetwork } from "../connect/SwitchNetwork"
import { BridgeForm, FrozenForm, MainForm } from "./BridgeForm"
import { BatchFlight, InFlight } from "./InFlight"
import { SignerStop } from "./SignerStop"

const STEP_NUMBER: Record<string, number> = { prepared: 1, submitted: 2, mined: 3, claimable: 4, claiming: 5, claimed: 6 }

type View = "form" | "proving" | "flight" | "batch"

/** The form shows live, or frozen on Submit's snapshot while it picks or after a stop before any send; a run has its own view. */
const viewOf = (s: Screen): View => (s.mode === "live" || s.view === "picking" || s.view === "failure" ? "form" : s.view)

/**
 * Compositor-only motion (the crossing's runner) and static text, so it holds while proving blocks the main thread.
 * Before the proof, Submit reads the note's journal and may check the recipient again; either can end the attempt.
 */
function ProvingPause({ label, demo, proving }: { label: bigint | undefined; demo: boolean; proving: boolean }) {
	return (
		<div className="grid gap-4" data-testid="proving">
			{label !== undefined ? (
				<LabelCrossing
					label={label}
					state="moving"
					fromNote={proving ? "Proving in this browser" : "Preparing the proof"}
					toNote="Arrives when claimed"
				/>
			) : null}
			<Callout
				tone="wait"
				busy
				role="status"
				title={
					proving
						? "Proving. The page may pause for a few seconds; it loads the proving files first if they are not loaded yet."
						: "Preparing the proof"
				}
			>
				{demo
					? "Nothing is sent until the proof is ready and the local dev account sends it."
					: "Nothing is sent until the proof is ready and your Ethereum wallet asks you."}
			</Callout>
		</div>
	)
}

function eyebrow(m: BridgeMachine, mode: View): string {
	if (mode === "batch") return batchStage(m) === "claimed" ? "Bridge complete" : `Bridge in progress · ${m.batch?.picks.length} notes`
	if (mode !== "flight") return "Bridge to Aztec"
	if (m.step === "claimed") return "Bridge complete"
	const n = STEP_NUMBER[m.failure?.during ?? (m.step as string)] ?? 1
	return `Bridge in progress · step ${n} of 6`
}

/**
 * A batch's notes and its Ethereum transactions: one for a run, any number for bridges read back together, and none
 * counted for a run that stopped before its first proof, which sent nothing.
 */
function batchSource(m: BridgeMachine): string {
	const picks = m.batch?.picks ?? []
	if (m.batch && stoppedBeforeProof(m.batch, m.failure)) return `From ${picks.length} pool notes.`
	// A pick's own hash goes when its state changes; its record keeps the one it was bridged in.
	const txs = new Set(
		picks.flatMap((p) => {
			const hash = p.record?.l1TxHash ?? p.l1TxHash
			return hash ? [hash.toLowerCase()] : []
		}),
	)
	return txs.size > 1
		? `From ${picks.length} pool notes, in ${txs.size} Ethereum transactions.`
		: `From ${picks.length} pool notes, in one Ethereum transaction.`
}

/** Where the bridge's funds come from: one note and its change, or a batch's notes. */
function Source({ mode }: { mode: View }) {
	const { bridge, source } = useApp()
	const { decimals, symbol } = source.deployment
	const { subject, machine: m } = bridge
	const note = subject?.note ?? null
	const amount = amountOf(m, subject)
	if (mode === "batch") return <p className="text-meta text-ink-3">{batchSource(m)}</p>
	// The main form lists its own picks, live or frozen.
	if (!note || (subject?.main && mode === "form")) return null
	return (
		<p className="text-meta text-ink-3">
			From the {plainAmount(note.value, decimals)} {symbol} note.
			{amount !== null && mode !== "form"
				? ` ${plainAmount(note.value - amount, decimals)} stays in the pool under the same label.`
				: ""}
		</p>
	)
}

/**
 * The amount on screen: a batch's notes together; else the attempt the stop names, which its Send again
 * repeats; else the record's once there is one, as an adopted record keeps its own, then the run's own
 * attempt's, unless the stop offers a resend; else Submit's, which such a resend sends.
 */
function amountOf(m: BridgeMachine, subject: { amount: bigint | null } | null): bigint | null {
	if (m.batch) return m.batch.picks.reduce((sum, p) => sum + pickAmount(p), 0n)
	const resends = m.failure !== null && RESUBMITS.has(m.failure.offer)
	return m.failure?.intent?.amount ?? (resends ? null : (m.record?.amount ?? m.attempt?.amount)) ?? subject?.amount ?? null
}

function Form({ screen }: { screen: Screen }) {
	const { subject } = useApp().bridge
	const note = subject?.note ?? null
	if (!subject?.main && !note) return null
	return (
		<div className="grid gap-4">
			<WrongNetwork then="submit" />
			{screen.mode === "frozen" ? <FrozenForm /> : subject?.main ? <MainForm /> : note ? <BridgeForm note={note} /> : null}
		</div>
	)
}

export function BridgeScreen() {
	const { bridge, source, go } = useApp()
	const { machine: m, subject, screen } = bridge
	const { decimals, symbol } = source.deployment
	const mode = viewOf(screen)
	const amount = amountOf(m, subject)
	const stepKey = typeof m.step === "object" ? "failed" : m.step
	return (
		<Panel data-testid="bridge-screen" data-step={stepKey} data-phase={m.phase} data-batch={batchStage(m) ?? undefined}>
			<div className="mb-4 flex flex-wrap items-start justify-between gap-3">
				<div>
					<p className="text-cap font-bold tracking-[0.06em] text-ink-3 uppercase">{eyebrow(m, mode)}</p>
					<h2 className="mt-1 text-2xl font-bold tracking-[-0.02em] [overflow-wrap:anywhere] sm:text-[2rem]">
						{amount !== null && mode !== "form" ? `${plainAmount(amount, decimals)} ${symbol} to Aztec` : "Bridge to Aztec"}
					</h2>
					<Source mode={mode} />
				</div>
				<ActionButton onClick={() => go("home")}>Back to balances</ActionButton>
			</div>
			<div className="mb-4 empty:hidden">
				<SignerStop />
			</div>
			{mode === "form" ? <Form screen={screen} /> : null}
			{mode === "proving" ? (
				<ProvingPause label={subject?.note?.label} demo={m.attempt?.demo === true} proving={m.phase === "proving"} />
			) : null}
			{mode === "flight" ? <InFlight /> : null}
			{mode === "batch" ? <BatchFlight /> : null}
		</Panel>
	)
}
