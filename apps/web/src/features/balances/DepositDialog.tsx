/**
 * Mint and deposit: the owner proves a deposit of an amount it chooses, mints the test token it lacks,
 * approves the entrypoint and deposits, one wallet prompt per step. Every refusal (an amount out of
 * bounds, a deployment the chain contradicts, a proof that fails) comes before the first prompt.
 * Closing the dialog asks the wallet for nothing more; a prompt already open stays the wallet's.
 */
import { type ReactNode, useEffect, useRef, useState } from "react"
import { isAddressEqual } from "viem"
import { useApp, usePageMessage } from "../../app/context"
import { useLive } from "../../app/live"
import { readsOnly } from "../../data/capabilities"
import { type DepositResult, runDeposit } from "../../data/deposit"
import { codeOf, messageOf, type UiCode } from "../../data/errors"
import { inputPrompt, parseAmount } from "../../data/parse"
import type { DepositIntent, DepositPort, DepositQuote, DepositStep, Session } from "../../data/ports"
import { ActionButton, Callout, Facts, Field, Modal, plainAmount, shortHex, type Step, Stepper } from "../../ui"

const LINKABLE =
	"A custom amount makes a deposit easy to link to what you later do with it. This is a demo pool: its token is a test token with no value."

export interface Run {
	intent: DepositIntent | null
	/** How many of the intent's steps are done. */
	done: number
	/** `null` while the run goes on. */
	result: DepositResult | null
	/** The step the wallet was last asked for: from its handoff on, it may go out. */
	asked?: number
	/** Start again found this run's deposit in the pool. */
	landed?: true
}

/**
 * A session's latest deposit run, kept by the app: a run goes on after its dialog closes or Balances unmounts, and
 * may still deposit. `id` tells it from a later run.
 */
export interface DepositRun {
	readonly id: number
	readonly session: Session
	readonly quote: DepositQuote
	readonly run: Run
}

type View =
	| { kind: "form"; busy?: true; refusal?: UiCode }
	| { kind: "review"; quote: DepositQuote }
	/** Shows the kept run. `checking`: Start again is reading whether its deposit landed; `recheck`: why it could not tell. */
	| { kind: "run"; checking?: true; recheck?: UiCode }

let runs = 0

/** Exact amounts in the deployment's token, as an input shows them. */
function useUnits() {
	const { decimals, symbol } = useApp().source.deployment
	return (value: bigint) => `${plainAmount(value, decimals)} ${symbol}`
}

/** A typed amount in base units, refused past the port's maximum before anything is read. */
function useDepositAmount(max: bigint | null) {
	const { decimals, symbol } = useApp().source.deployment
	const [text, setText] = useState("")
	const parsed = parseAmount(text, decimals)
	const over = parsed !== null && max !== null && parsed > max
	const amount = parsed !== null && parsed > 0n && !over ? parsed : null
	const limit = max === null ? "" : ` and at most ${plainAmount(max, decimals)} ${symbol}, this pool's maximum per deposit`
	const error = text !== "" && amount === null ? `Enter an amount above zero${limit}.` : undefined
	return { text, setText, amount, error, prompt: inputPrompt(text, amount !== null, "amount") }
}

/** Why the deposit cannot ask the wallet now, or `undefined`. */
function useDepositBlock(session: Session): string | undefined {
	const { source, live } = useApp()
	const { account, chainId } = useLive(live)
	if (account === null || !isAddressEqual(account, session.owner)) return messageOf("DEPOSIT_FROM_OWNER")
	if (chainId !== source.deployment.chainId) return messageOf("CHAIN_MISMATCH")
	return undefined
}

/**
 * The run's intent while its deposit, the one step that makes a note, may be on its way or in the pool: asked of the
 * wallet and not settled, unconfirmed, or mined and judged failed, which a reorg can undo. Else `null`; a run whose
 * deposit's handoff refuses, its dialog closed, never sent it.
 */
function depositMaybeOut(run: Run): DepositIntent | null {
	const failed = run.result?.ok === false ? run.result : null
	const at = run.result === null ? run.asked : failed && (failed.uncertain || failed.txHash) ? failed.at : undefined
	return at !== undefined && run.intent?.steps[at]?.kind === "deposit" ? run.intent : null
}

/** Whether the dialog shows the kept run at any stage, the form included: a second deposit waits for the first's check. */
const holds = (kept: DepositRun | null) => kept !== null && !kept.run.landed && depositMaybeOut(kept.run) !== null

/** Records what Start again read of run `id`: a landed run stays kept to say so, one not in the pool is dropped. */
const checked =
	(id: number, landed: boolean) =>
	(kept: DepositRun | null): DepositRun | null => {
		if (kept?.id !== id) return kept
		return landed ? { ...kept, run: { ...kept.run, landed } } : null
	}

/**
 * Whether the run's deposit landed, `DEPOSIT_PENDING` while its transaction waits to be mined, or
 * `DEPOSIT_ACCOUNT_PENDING` while the page holds no readable hash for it (none, or one the endpoint does not hold, as
 * after a speed-up or cancel from the wallet) and any transaction from the account waits. With a hash the wait is read
 * first, so a deposit mined between the reads is seen landed, and a mined one is looked for at its receipt's block,
 * which a node behind it cannot answer for; without one, a deposit mined during the check reads as waiting until the
 * next check. "Waiting" is what the page's Ethereum read endpoint holds. With nothing waiting there, it starts again
 * only once a mined transaction has used the deposit's nonce (`DEPOSIT_NOT_MINED` until then): a deposit dropped
 * everywhere keeps the form closed until any transaction from the account is mined or the page reloads.
 */
export async function checkLanded(
	session: Pick<Session, "l1TxState">,
	port: Pick<DepositPort, "landed" | "seek">,
	run: Run,
	intent: DepositIntent,
): Promise<boolean | UiCode> {
	const hash = run.result?.ok === false ? run.result.txHash : undefined
	const state = hash === undefined ? "unknown" : await session.l1TxState(hash)
	if (state === "pending") return "DEPOSIT_PENDING"
	if (hash !== undefined && state !== "unknown") return port.landed(intent.id, hash)
	const seen = await port.seek(intent.id)
	if (seen === "waiting") return "DEPOSIT_ACCOUNT_PENDING"
	return seen === "unmined" ? "DEPOSIT_NOT_MINED" : seen === "landed"
}

/** The dialog's stages; a later click, Back or closing makes every earlier run's next handoff refuse. */
function useDepositFlow(session: Session, port: DepositPort) {
	const { source, live, refreshAfterTx, depositRun: kept, setDepositRun } = useApp()
	const [view, setView] = useState<View>({ kind: "form" })
	// The kept run takes the dialog over at any render where its deposit may be out, and keeps it once its run
	// ends, so how it ended stays on screen; only Start again or closing leaves it.
	if (view.kind !== "run" && holds(kept)) setView({ kind: "run" })
	const attempt = useRef(0)
	useEffect(
		() => () => {
			attempt.current++
		},
		[],
	)
	const current = (n: number) => attempt.current === n
	return {
		view,
		kept,
		async review(value: bigint) {
			const n = ++attempt.current
			setView({ kind: "form", busy: true })
			const next = await port.quote(value).then(
				(quote): View => ({ kind: "review", quote }),
				(err: unknown): View => ({ kind: "form", refusal: codeOf(err) ?? "RPC_FAILED" }),
			)
			if (current(n)) setView(next)
		},
		async start(quote: DepositQuote) {
			const n = ++attempt.current
			const id = ++runs
			let run: Run = { intent: null, done: 0, result: null }
			setDepositRun({ id, session, quote, run })
			setView({ kind: "run" })
			const show = (patch: Partial<Run>) => {
				run = { ...run, ...patch }
				setDepositRun((k) => (k?.id === id ? { ...k, run } : k))
			}
			const deps = {
				port,
				owner: session.owner,
				live: live.walletContext,
				chainId: source.deployment.chainId,
				current: () => current(n),
			}
			const result = await runDeposit(deps, quote, (e) => {
				if (e.kind === "prepared") show({ intent: e.intent })
				if (e.kind === "asked") show({ asked: e.index })
				if (e.kind === "done") show({ done: e.index + 1 })
			})
			show({ result })
			refreshAfterTx()
		},
		back() {
			attempt.current++
			setView({ kind: "form" })
		},
		/**
		 * Back to the form, unless the run's deposit may have gone out: then only once `checkLanded` finds it cannot
		 * land. A check the dialog closes on leaves the run kept, so reopening checks again.
		 */
		async again() {
			const n = ++attempt.current
			const intent = kept === null ? null : depositMaybeOut(kept.run)
			if (kept === null || intent === null) return setView({ kind: "form" })
			setView({ kind: "run", checking: true })
			// The deposit may be out, so a check that could not read the chain cannot say it sent nothing.
			const landed = await checkLanded(session, port, kept.run, intent).catch((): UiCode => "DEPOSIT_UNCERTAIN")
			if (!current(n)) return
			if (typeof landed !== "boolean") return setView({ kind: "run", recheck: landed })
			setDepositRun(checked(kept.id, landed))
			setView(landed ? { kind: "run" } : { kind: "form" })
			if (landed) refreshAfterTx()
		},
	}
}

function stepName(step: DepositStep, units: (v: bigint) => string): string {
	if (step.kind === "mint") return `Mint ${units(step.amount)}`
	if (step.kind === "deposit") return `Deposit ${units(step.amount)}`
	return step.amount === 0n ? "Reset the allowance to 0" : `Approve ${units(step.amount)}`
}

/** Proving, then each step of the intent; the step the run stopped at reads failed, or unconfirmed when it may have gone out. */
function progressOf(run: Run, units: (v: bigint) => string): Step[] {
	const failed = run.result?.ok === false ? run.result : null
	const stoppedAt = failed ? (failed.at ?? -1) : null
	const status = (i: number): Step["status"] => {
		const done = run.landed || (i < 0 ? run.intent !== null : i < run.done)
		if (done) return "done"
		if (stoppedAt === i) return "failed"
		return run.result === null && (i < 0 || i === run.done) ? "current" : "todo"
	}
	const prove: Step = { key: "prove", name: "Prove the deposit", status: status(-1) }
	const steps = (run.intent?.steps ?? []).map(
		(s, i): Step => ({
			key: s.id,
			name: stepName(s, units),
			status: status(i),
			...(failed?.uncertain && stoppedAt === i && !run.landed ? { meta: "unconfirmed" } : {}),
		}),
	)
	return [prove, ...steps]
}

function Outcome({ run, result, recheck }: { run: Run; result: DepositResult; recheck?: UiCode }) {
	const say = usePageMessage()
	if (run.landed)
		return (
			<Callout tone="ok" title="Your earlier deposit landed" role="status">
				Its note is in the pool, so the page started no new deposit.
			</Callout>
		)
	if (result.ok)
		return (
			<Callout tone="ok" title="Deposited" role="status">
				Your note is in the pool. It reads not approved yet until the pool's ASP approves it; the list below updates on its own.
			</Callout>
		)
	return (
		<Callout tone={result.uncertain ? "attn" : "bad"} title={result.uncertain ? "Not confirmed" : "The deposit stopped"} role="alert">
			<p data-testid="deposit-failed" data-code={result.code}>
				{say(result.code)}
			</p>
			{result.txHash ? (
				<p className="font-mono text-meta" title={result.txHash}>
					Transaction {shortHex(result.txHash)}
				</p>
			) : null}
			{recheck ? (
				<p data-testid="deposit-recheck" data-code={recheck}>
					{say(recheck)}
				</p>
			) : null}
		</Callout>
	)
}

function QuoteFacts({ quote }: { quote: DepositQuote }) {
	const units = useUnits()
	return (
		<Facts
			facts={[
				{ key: "value", term: "Deposit", value: units(quote.value) },
				{ key: "fee", term: "Pool fee", value: units(quote.fee) },
				{ key: "debit", term: "Taken from your account", value: units(quote.debit) },
				{ key: "mint", term: "Minted first", value: quote.shortfall > 0n ? units(quote.shortfall) : "Nothing" },
			]}
		/>
	)
}

interface Props {
	session: Session
	port: DepositPort
	onClose(): void
}

/** The test list's caps, which the page states and cannot check: how much of each is left is the list's own count. */
function ListCapsNote({ caps }: { caps: NonNullable<DepositPort["listCaps"]> }) {
	const units = useUnits()
	return (
		<p className="text-meta text-ink-3" data-testid="deposit-caps">
			This test pool's list approves at most {caps.labelCap} deposits from accounts other than those it always approves,{" "}
			{units(caps.valueCap)} in all, counted from the pool's start. Past either cap a deposit still lands in the pool but is never
			approved, so it can't be bridged, and this page can't tell how much of either is left.
		</p>
	)
}

function DepositForm({
	port,
	flow,
	field,
}: {
	port: DepositPort
	flow: ReturnType<typeof useDepositFlow>
	field: ReturnType<typeof useDepositAmount>
}) {
	const units = useUnits()
	const say = usePageMessage()
	const { symbol } = useApp().source.deployment
	const view = flow.view.kind === "form" ? flow.view : { kind: "form" as const }
	return (
		<>
			<Field
				label={`Amount (${symbol})`}
				inputMode="decimal"
				value={field.text}
				onValue={field.setText}
				error={field.error}
				hint={port.maxValue === null ? undefined : `At most ${units(port.maxValue)} per deposit.`}
			/>
			<p className="text-meta text-ink-3">{LINKABLE}</p>
			{port.listCaps ? <ListCapsNote caps={port.listCaps} /> : null}
			{view.refusal ? (
				<Callout tone="bad" title="Nothing was sent" role="alert">
					<p data-testid="deposit-refused" data-code={view.refusal}>
						{say(view.refusal)}
					</p>
				</Callout>
			) : null}
			<ActionButton
				variant="primary"
				disabledReason={view.busy ? "Reading the pool's fee and your balance…" : undefined}
				prompt={field.prompt}
				onClick={() => {
					if (field.amount !== null) void flow.review(field.amount)
				}}
			>
				Review
			</ActionButton>
		</>
	)
}

function stateOf(view: View, run: Run | undefined): string {
	if (run === undefined) return view.kind
	if (run.result === null) return "running"
	return run.result.ok || run.landed ? "done" : "stopped"
}

type Flow = ReturnType<typeof useDepositFlow>
type RunView = Extract<View, { kind: "run" }>

/** The kept run's progress and outcome. */
function RunPart({ view, run }: { view: RunView; run: Run }) {
	const units = useUnits()
	return (
		<>
			<Stepper label="Deposit progress" steps={progressOf(run, units)} />
			{run.result ? <Outcome run={run} result={run.result} recheck={view.recheck} /> : null}
		</>
	)
}

/** Start again, while the kept run stopped short of a deposit the pool shows. */
function StartAgain({ flow, view, run }: { flow: Flow; view: RunView; run: Run }) {
	if (run.result?.ok !== false || run.landed) return null
	return (
		<ActionButton
			disabledReason={view.checking ? "Checking whether your deposit landed…" : undefined}
			onClick={() => void flow.again()}
		>
			Start again
		</ActionButton>
	)
}

export function DepositDialog({ session, port, onClose }: Props) {
	const flow = useDepositFlow(session, port)
	const field = useDepositAmount(port.maxValue)
	const block = useDepositBlock(session)
	const { view } = flow
	const shown = view.kind === "run" && flow.kept ? { view, kept: flow.kept } : null
	const quote = view.kind === "review" ? view.quote : shown?.kept.quote
	return (
		<Modal
			open
			onOpenChange={(o) => !o && onClose()}
			title="Mint and deposit"
			description="Deposits the pool's test token to a note of your own, minting what your account lacks first."
			data-testid="deposit-dialog"
			data-state={stateOf(view, shown?.kept.run)}
		>
			{view.kind === "form" ? <DepositForm port={port} flow={flow} field={field} /> : null}
			{quote ? <QuoteFacts quote={quote} /> : null}
			{view.kind === "review" ? (
				<div className="flex flex-wrap gap-2">
					<ActionButton variant="primary" disabledReason={block} onClick={() => void flow.start(view.quote)}>
						{view.quote.shortfall > 0n ? "Mint and deposit" : "Deposit"}
					</ActionButton>
					<ActionButton onClick={flow.back}>Back</ActionButton>
				</div>
			) : null}
			{shown ? <RunPart view={shown.view} run={shown.kept.run} /> : null}
			<div className="flex justify-end gap-2">
				{shown ? <StartAgain flow={flow} view={shown.view} run={shown.kept.run} /> : null}
				<ActionButton onClick={onClose}>Close</ActionButton>
			</div>
		</Modal>
	)
}

/**
 * The dialog and its open state, for a parent that outlives the entry it opens from: the first deposit
 * replaces the empty list holding that entry. It shows only for the session it was opened in, and opens on that
 * session's run while its deposit may be on its way or in the pool, until Start again has checked it. The hold lasts
 * no longer than the session, and a wallet that never answers the deposit's request keeps the dialog on that run for
 * all of it.
 */
export function useDepositDialog(session: Session): { open(): void; dialog: ReactNode } {
	const [openIn, setOpenIn] = useState<Session | null>(null)
	const port = usePageDeposit(session)
	const dialog = openIn === session && port ? <DepositDialog session={session} port={port} onClose={() => setOpenIn(null)} /> : null
	return { open: () => setOpenIn(session), dialog }
}

/** The session's deposit where the page takes one: none where the build only reads (`readsOnly`). */
export function usePageDeposit(session: Session): DepositPort | undefined {
	return readsOnly(useApp().source.deployment) ? undefined : session.deposit
}

/** Mint and deposit; nothing where the page takes no deposit. */
export function DepositEntry({
	session,
	onOpen,
	variant = "secondary",
}: {
	session: Session
	onOpen(): void
	variant?: "primary" | "secondary"
}) {
	if (!usePageDeposit(session)) return null
	return (
		<ActionButton variant={variant} onClick={onOpen}>
			Mint and deposit
		</ActionButton>
	)
}
