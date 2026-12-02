/**
 * Mint and deposit: the owner proves a deposit of an amount it chooses, mints the test token it lacks,
 * approves the entrypoint and deposits, one wallet prompt per step. Every refusal (an amount out of
 * bounds, a deployment the chain contradicts, a proof that fails) comes before the first prompt.
 * Closing the dialog asks the wallet for nothing more; a prompt already open stays the wallet's.
 */
import { type ReactNode, useEffect, useRef, useState } from "react"
import { isAddressEqual } from "viem"
import { useApp } from "../../app/context"
import { useLive } from "../../app/live"
import { type DepositResult, runDeposit } from "../../data/deposit"
import { codeOf, messageOf, type UiCode } from "../../data/errors"
import { inputPrompt, parseAmount } from "../../data/parse"
import type { DepositIntent, DepositPort, DepositQuote, DepositStep, Session } from "../../data/ports"
import { ActionButton, Callout, Facts, Field, Modal, plainAmount, shortHex, type Step, Stepper } from "../../ui"

const LINKABLE =
	"A custom amount makes a deposit easy to link to what you later do with it. This is a demo pool: its token is a test token with no value."

interface Run {
	intent: DepositIntent | null
	/** How many of the intent's steps are done. */
	done: number
	/** `null` while the run goes on. */
	result: DepositResult | null
	/** Start again found this unconfirmed run's deposit in the pool. */
	landed?: true
	/** Why Start again could not tell whether the deposit landed; it started nothing. */
	recheck?: UiCode
	/** Start again is reading whether the deposit landed. */
	checking?: true
}

type View =
	| { kind: "form"; busy?: true; refusal?: UiCode }
	| { kind: "review"; quote: DepositQuote }
	| { kind: "run"; quote: DepositQuote; run: Run }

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
 * The run's intent when it stopped at its deposit, the one step that makes a note, after that send may have gone
 * out: unconfirmed, or mined and judged failed, which a reorg can undo. Else `null`.
 */
function depositMaybeOut(run: Run): DepositIntent | null {
	const failed = run.result?.ok === false ? run.result : null
	if (!failed || failed.at === undefined || !(failed.uncertain || failed.txHash)) return null
	return run.intent?.steps[failed.at]?.kind === "deposit" ? run.intent : null
}

/** A run whose deposit may be in the pool, kept by the dialog's parent so that closing the dialog does not skip its check. */
export interface Held {
	readonly quote: DepositQuote
	readonly run: Run
}

/** The dialog's stages; a later click, Back or closing makes every earlier run's next handoff refuse. */
function useDepositFlow(session: Session, port: DepositPort, held: Held | null, onHold: (h: Held | null) => void) {
	const { source, live, refresh } = useApp()
	const [view, setView] = useState<View>(held ? { kind: "run", ...held } : { kind: "form" })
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
			let run: Run = { intent: null, done: 0, result: null }
			const show = (patch: Partial<Run>) => {
				run = { ...run, ...patch }
				if (current(n)) setView({ kind: "run", quote, run })
			}
			show({})
			const deps = {
				port,
				owner: session.owner,
				live: live.walletContext,
				chainId: source.deployment.chainId,
				current: () => current(n),
			}
			const result = await runDeposit(deps, quote, (e) => {
				if (e.kind === "prepared") show({ intent: e.intent })
				if (e.kind === "done") show({ done: e.index + 1 })
			})
			show({ result })
			if (depositMaybeOut(run)) onHold({ quote, run })
			refresh()
		},
		back() {
			attempt.current++
			setView({ kind: "form" })
		},
		/**
		 * Back to the form, unless the run's deposit may have gone out: then only once the pool shows it did not land.
		 * A check the dialog closes on keeps the run held, so reopening checks again.
		 */
		async again(quote: DepositQuote, run: Run) {
			const n = ++attempt.current
			const intent = depositMaybeOut(run)
			if (intent === null) return setView({ kind: "form" })
			const { recheck: _, checking: __, ...rest } = run
			setView({ kind: "run", quote, run: { ...rest, checking: true } })
			const landed = await port.landed(intent.id).catch((err: unknown) => codeOf(err) ?? "RPC_FAILED")
			if (!current(n)) return
			if (typeof landed !== "boolean") return setView({ kind: "run", quote, run: { ...rest, recheck: landed } })
			onHold(null)
			if (!landed) return setView({ kind: "form" })
			setView({ kind: "run", quote, run: { ...rest, landed } })
			refresh()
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

function Outcome({ run, result }: { run: Run; result: DepositResult }) {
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
				{messageOf(result.code)}
			</p>
			{result.txHash ? (
				<p className="font-mono text-meta" title={result.txHash}>
					Transaction {shortHex(result.txHash)}
				</p>
			) : null}
			{run.recheck ? (
				<p data-testid="deposit-recheck-failed" data-code={run.recheck}>
					{messageOf(run.recheck)}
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
	/** A run of this session to reopen on, whose deposit may be in the pool. */
	held: Held | null
	/** Called with a run whose deposit may be in the pool when it stops, and with `null` once Start again has checked it. */
	onHold(h: Held | null): void
	onClose(): void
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
			{view.refusal ? (
				<Callout tone="bad" title="Nothing was sent" role="alert">
					<p data-testid="deposit-refused" data-code={view.refusal}>
						{messageOf(view.refusal)}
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

function stateOf(view: View): string {
	if (view.kind !== "run") return view.kind
	if (view.run.result === null) return "running"
	return view.run.result.ok || view.run.landed ? "done" : "stopped"
}

export function DepositDialog({ session, port, held, onHold, onClose }: Props) {
	const flow = useDepositFlow(session, port, held, onHold)
	const field = useDepositAmount(port.maxValue)
	const block = useDepositBlock(session)
	const units = useUnits()
	const { view } = flow
	return (
		<Modal
			open
			onOpenChange={(o) => !o && onClose()}
			title="Mint and deposit"
			description="Deposits the pool's test token to a note of your own, minting what your account lacks first."
			data-testid="deposit-dialog"
			data-state={stateOf(view)}
		>
			{view.kind === "form" ? <DepositForm port={port} flow={flow} field={field} /> : <QuoteFacts quote={view.quote} />}
			{view.kind === "review" ? (
				<div className="flex flex-wrap gap-2">
					<ActionButton variant="primary" disabledReason={block} onClick={() => void flow.start(view.quote)}>
						{view.quote.shortfall > 0n ? "Mint and deposit" : "Deposit"}
					</ActionButton>
					<ActionButton onClick={flow.back}>Back</ActionButton>
				</div>
			) : null}
			{view.kind === "run" ? <Stepper label="Deposit progress" steps={progressOf(view.run, units)} /> : null}
			{view.kind === "run" && view.run.result ? <Outcome run={view.run} result={view.run.result} /> : null}
			<div className="flex justify-end gap-2">
				{view.kind === "run" && view.run.result?.ok === false && !view.run.landed ? (
					<ActionButton
						disabledReason={view.run.checking ? "Checking whether your deposit landed…" : undefined}
						onClick={() => void flow.again(view.quote, view.run)}
					>
						Start again
					</ActionButton>
				) : null}
				<ActionButton onClick={onClose}>Close</ActionButton>
			</div>
		</Modal>
	)
}

/**
 * The dialog and its open state, for a parent that outlives the entry it opens from: the first deposit
 * replaces the empty list holding that entry. It shows only for the session it was opened in, and reopens on a run
 * of that session whose deposit may be in the pool until Start again has checked it.
 */
export function useDepositDialog(session: Session): { open(): void; dialog: ReactNode } {
	const [openIn, setOpenIn] = useState<Session | null>(null)
	const [held, setHeld] = useState<{ session: Session; held: Held } | null>(null)
	const port = session.deposit
	const dialog =
		openIn === session && port ? (
			<DepositDialog
				session={session}
				port={port}
				held={held?.session === session ? held.held : null}
				onHold={(h) => setHeld(h ? { session, held: h } : null)}
				onClose={() => setOpenIn(null)}
			/>
		) : null
	return { open: () => setOpenIn(session), dialog }
}

/** Mint and deposit; nothing where the session offers no deposit. */
export function DepositEntry({
	session,
	onOpen,
	variant = "secondary",
}: {
	session: Session
	onOpen(): void
	variant?: "primary" | "secondary"
}) {
	if (!session.deposit) return null
	return (
		<ActionButton variant={variant} onClick={onOpen}>
			Mint and deposit
		</ActionButton>
	)
}
