import { useApp } from "../../app/context"
import { type BridgeMachine, reselects } from "../../data/bridge-machine"
import { batchStage } from "../../data/model"
import { ActionButton, Callout, formatAmount, LabelCrossing, Panel } from "../../ui"
import { WrongNetwork } from "../connect/SwitchNetwork"
import { BridgeForm, MainForm } from "./BridgeForm"
import { BatchFlight, InFlight } from "./InFlight"

const PROVING = new Set(["starting", "preflight", "proving"])
const STEP_NUMBER: Record<string, number> = { prepared: 1, submitted: 2, mined: 3, claimable: 4, claiming: 5, claimed: 6 }

/**
 * A batch, once started, keeps its own screen: after it settles its notes stay on view, never the form.
 * The main form comes back for any failure it answers by picking again, `prepared` ones included.
 */
function modeOf(m: BridgeMachine, main: boolean): "form" | "proving" | "flight" | "batch" {
	if (m.batch !== null) return "batch"
	const before = m.step === "preparing" || m.failure?.during === "preparing" || (main && reselects(m))
	if (!before) return "flight"
	return m.attempt !== null && PROVING.has(m.phase) && !m.failure ? "proving" : "form"
}

/** Compositor-only motion (the crossing's runner) and static text, so it holds while proving blocks the main thread. */
function ProvingPause({ label }: { label: bigint | undefined }) {
	return (
		<div className="grid gap-4" data-testid="proving">
			{label !== undefined ? (
				<LabelCrossing label={label} state="moving" fromNote="Proving in this browser" toNote="Arrives when claimed" />
			) : null}
			<Callout
				tone="wait"
				busy
				role="status"
				title="Proving — the page may pause for a few seconds; the first use downloads about 21 MB"
			>
				Nothing is sent until the proof is ready and your Ethereum wallet asks you.
			</Callout>
		</div>
	)
}

function eyebrow(m: BridgeMachine, mode: ReturnType<typeof modeOf>): string {
	if (mode === "batch") return batchStage(m) === "claimed" ? "Bridge complete" : `Bridge in progress · ${m.batch?.picks.length} notes`
	if (mode !== "flight") return "Bridge to Aztec"
	if (m.step === "claimed") return "Bridge complete"
	const n = STEP_NUMBER[m.failure?.during ?? (m.step as string)] ?? 1
	return `Bridge in progress · step ${n} of 6`
}

/** Where the bridge's funds come from: one note and its change, or a batch's notes. */
function Source({ mode }: { mode: ReturnType<typeof modeOf> }) {
	const { bridge, source } = useApp()
	const { decimals, symbol } = source.deployment
	const { subject, machine: m } = bridge
	const note = subject?.note ?? null
	const amount = subject?.amount ?? null
	if (mode === "batch")
		return <p className="text-meta text-ink-3">From {m.batch?.picks.length} pool notes, in one Ethereum transaction.</p>
	// The main form lists its own picks for the amount typed, which an earlier run's note could contradict.
	if (!note || (subject?.main && mode === "form")) return null
	return (
		<p className="text-meta text-ink-3">
			From the {formatAmount(note.value, decimals)} {symbol} note.
			{amount !== null && mode !== "form"
				? ` ${formatAmount(note.value - amount, decimals)} stays in the pool under the same label.`
				: ""}
		</p>
	)
}

/** The amount on screen: the bridge's, or a batch's notes together. */
function amountOf(m: BridgeMachine, subject: { amount: bigint | null } | null): bigint | null {
	return m.batch ? m.batch.picks.reduce((sum, p) => sum + p.amount, 0n) : (subject?.amount ?? null)
}

function Form() {
	const { subject } = useApp().bridge
	const note = subject?.note ?? null
	if (!subject?.main && !note) return null
	return (
		<div className="grid gap-4">
			<WrongNetwork then="submit" />
			{subject?.main ? <MainForm /> : note ? <BridgeForm note={note} /> : null}
		</div>
	)
}

export function BridgeScreen() {
	const { bridge, source, go } = useApp()
	const { machine: m, subject } = bridge
	const { decimals, symbol } = source.deployment
	const mode = modeOf(m, subject?.main === true)
	const amount = amountOf(m, subject)
	const stepKey = typeof m.step === "object" ? "failed" : m.step
	return (
		<Panel data-testid="bridge-screen" data-step={stepKey} data-phase={m.phase} data-batch={batchStage(m) ?? undefined}>
			<div className="mb-4 flex flex-wrap items-start justify-between gap-3">
				<div>
					<p className="text-cap font-bold tracking-[0.06em] text-ink-3 uppercase">{eyebrow(m, mode)}</p>
					<h2 className="mt-1 text-2xl font-bold tracking-[-0.02em] sm:text-[2rem]">
						{amount !== null && mode !== "form" ? `${formatAmount(amount, decimals)} ${symbol} to Aztec` : "Bridge to Aztec"}
					</h2>
					<Source mode={mode} />
				</div>
				<ActionButton onClick={() => go("home")}>Back to balances</ActionButton>
			</div>
			{mode === "form" ? <Form /> : null}
			{mode === "proving" ? <ProvingPause label={subject?.note?.label} /> : null}
			{mode === "flight" ? <InFlight /> : null}
			{mode === "batch" ? <BatchFlight /> : null}
		</Panel>
	)
}
