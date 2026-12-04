import { useQueryClient } from "@tanstack/react-query"
import { type ReactNode, useState } from "react"
import type { Address } from "viem"
import { type AnswersAt, rereadFrom } from "../../app/answers"
import { useApp } from "../../app/context"
import { ALLOW_LIST_KEY } from "../../app/queries"
import { inPairs } from "../../data/chunks"
import { changesOf } from "../../data/pending"
import type { LabelSend } from "../../data/send-plan"
import type { AztecAddress } from "../../data/stack-types"
import { ActionButton, Callout, Facts, Modal, plainAmount } from "../../ui"
import { useLabelsReason } from "../balances/reasons"
import { listedAt, PRIVATE_PUBLIC } from "./ExitDialogs"
import { type PlanForm, usePlanForm } from "./SendDialog"
import { type EndCopy, FundsSkeleton, Parts, ReadFailed, RoomNote, SendEnd, SendProgress, type SpendWords } from "./SendViews"
import { type SeriesStep, seriesEnd, stepsOf } from "./series"
import { AmountField, bound, FailedCallout, OwnerWarning, PayeeField, PublicWithdrawWarning, useFactsOf, usePayee } from "./shared"
import { type Series, type SeriesAction, useSendSeries } from "./useSendSeries"

type LabelsAction = Exclude<SeriesAction, "transferPrivate">

const WORDS: Record<LabelsAction, SpendWords> = {
	exitPrivate: { noun: "withdrawal", verb: "withdraw" },
	unshield: { noun: "unshield", verb: "unshield" },
}

/** What each call of a one-amount spend makes public, and the button that offers the most it moves leaving change. */
const CARRIER: Record<LabelsAction, { one: string; many: string; offer: string }> = {
	exitPrivate: { one: "ticket", many: "tickets", offer: "Withdraw" },
	unshield: { one: "credit", many: "credits", offer: "Unshield" },
}

const END: Record<LabelsAction, EndCopy> = {
	exitPrivate: {
		done: "The exit is on Aztec, one ticket for each label or pair of labels. Collect each on Ethereum from Exits once its epoch is proven.",
		verb: "Withdraw",
	},
	unshield: { done: "Unshielded. The amount is in your public balance; withdraw it to Ethereum from there.", verb: "Unshield" },
}

const UNSHIELD_PUBLIC =
	"Public: your Aztec account and each credit to your public balance, one for every two labels in a transaction (their total) and one for a label left over."

const TICKETS_PAYER =
	"Each ticket is collected in its own Ethereum transaction, paid in gas by a funded Ethereum account. Not your pool owner's: collecting from it links the owner to this payee in public."

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`

const labelsIn = (steps: readonly { sends: readonly unknown[] }[]) => steps.reduce((n, s) => n + s.sends.length, 0)

/** An exit's tickets: one per call, as `inPairs` groups each transaction's labels. */
const ticketsIn = (steps: readonly { sends: readonly LabelSend[] }[]) => steps.reduce((n, s) => n + inPairs(s.sends).length, 0)

/** What each of an exit's tickets carries. */
function ticketAmounts(tickets: number, labels: number): string {
	if (tickets === labels) return "each with its label's amount"
	return labels === 2 * tickets ? "each with two labels' total" : "each with one label's amount or two labels' total"
}

/** What an exit across labels makes public once each transaction lands on Aztec: one ticket per call, all to the one payee. */
function exitPublic(steps: readonly SeriesStep[]): string {
	const tickets = ticketsIn(steps)
	if (tickets === 1) return PRIVATE_PUBLIC
	const shared = steps.some((s) => inPairs(s.sends).length > 1) ? " Tickets in one Aztec transaction also show they share a sender." : ""
	return `Public: ${tickets} tickets to this payee, ${ticketAmounts(tickets, labelsIn(steps))}. No ticket names your Aztec account or a label, but the payee links them, and the amounts and timing can still link them to you.${shared}`
}

/** Before the review or the click: the approvals, then which labels pay what in each transaction. No time: none is measured for these calls. */
function PlanPreview({ txs, children }: { txs: readonly (readonly LabelSend[])[]; children?: ReactNode }) {
	return (
		<section data-testid="send-preview" className="grid gap-2 rounded-control bg-glass-2 px-3 py-2.5">
			<p className="text-ui font-semibold">{plural(txs.length, "approval")} in your wallet</p>
			<ol className="grid gap-2">
				{txs.map((sends, i) => (
					<li key={sends[0]?.label.toString() ?? i} data-testid="send-preview-tx" className="grid gap-1">
						{txs.length > 1 ? <span className="text-cap font-semibold text-ink-3">Transaction {i + 1}</span> : null}
						<Parts sends={sends} />
					</li>
				))}
			</ol>
			{children}
		</section>
	)
}

/**
 * Warns, never refuses: a call that carries only parts past their label's room shows a label's whole balance, or nearly,
 * or a sum of such, which can tie it to how those labels were funded. Offers the most this spend moves without one.
 */
function LabelExposure({ form, action }: { form: PlanForm; action: LabelsAction }) {
	const { source } = useApp()
	const plan = form.plan
	if (!plan || plan.exposed.length === 0) return null
	const { decimals, symbol } = source.deployment
	const { one, many, offer } = CARRIER[action]
	const n = plan.exposed.length
	const most = `${plainAmount(plan.undrained, decimals)} ${symbol}`
	return (
		<Callout
			tone="attn"
			role="status"
			title={
				n === 1 ? `This amount empties a label in a ${one} of its own` : `This amount empties ${n} labels in ${many} of their own`
			}
		>
			<span data-testid="label-exposure">
				A {one} that carries all, or nearly all, of a label's balance, alone or beside another such part, can tie it to how that
				label was funded.{" "}
				{plan.undrained > 0n
					? `${offer} ${most} instead to leave change in every label.`
					: "No smaller amount avoids it with these labels."}
			</span>
			{plan.undrained > 0n ? (
				<div className="mt-2">
					<ActionButton onClick={() => form.amount.setText(plainAmount(plan.undrained, decimals))}>
						{offer} {most}
					</ActionButton>
				</div>
			) : null}
		</Callout>
	)
}

function PlanAmount(p: { form: PlanForm; account: AztecAddress; action: LabelsAction; note: string }) {
	const { form, account, action, note } = p
	const words = WORDS[action]
	const { funds, room } = form
	if (!funds.ready && funds.failed) return <ReadFailed status={funds.status} account={account} />
	if (!funds.ready || !room) return <FundsSkeleton status={funds.ready ? "" : funds.status} paused={!funds.ready && funds.paused} />
	return (
		<>
			<AmountField field={form.amount} />
			<RoomNote funds={funds} room={room} limits={form.limits} words={words} />
			{form.plan ? (
				<PlanPreview txs={form.plan.txs}>
					<p className="text-xs text-ink-3">{note}</p>
				</PlanPreview>
			) : null}
			<LabelExposure form={form} action={action} />
		</>
	)
}

/**
 * What a one-amount spend keeps across its series: the form, planned from `action`'s labels by the exit rule, so a
 * failure or a remainder comes back to it filled, and the series that runs it.
 */
function useLabelsSpend(account: AztecAddress, action: LabelsAction) {
	const { source } = useApp()
	const client = useQueryClient()
	// A remainder is planned from reads started after its click, never from what was cached or out before.
	const [at, setAt] = useState<AnswersAt | null>(null)
	const form = usePlanForm(account, at, action, "exit")
	const series = useSendSeries(account, action)
	const { state } = series
	const rest = (amount: bigint) => {
		series.reset()
		form.amount.setText(plainAmount(amount, source.deployment.decimals))
		setAt(rereadFrom(client, [["aztec", account], [ALLOW_LIST_KEY]]))
	}
	const end = state.kind === "ended" ? seriesEnd(state.series.steps, state.results) : null
	const closed = useLabelsReason()(action)
	const unread = !form.funds.ready && form.funds.failed ? form.funds.status : undefined
	const blocked = closed ?? unread ?? (form.room?.max === 0n ? `No label can ${WORDS[action].verb} now.` : undefined)
	const steps = () => (form.plan ? stepsOf(form.plan.txs, (s) => changesOf(action, s.amount, s)) : null)
	return { form, series, rest, end, blocked, closed, steps }
}

type Spend = ReturnType<typeof useLabelsSpend>

/** The dialog around a one-amount spend: its progress while out, how it ended, or `body` (the form, or a review). */
function LabelsShell(p: {
	account: AztecAddress
	action: LabelsAction
	s: Spend
	title: string
	description: string
	body: ReactNode
	onClose(): void
}) {
	const { state } = p.s.series
	const shown = p.s.end && p.s.end.kind !== "failed" ? p.s.end : null
	const handed = state.kind === "sending" && state.stage !== "preparing"
	return (
		<Modal
			open
			onOpenChange={(o) => !o && p.onClose()}
			title={p.title}
			description={p.description}
			data-testid="action-dialog"
			data-action={p.action === "exitPrivate" ? "exit-labels" : "unshield-labels"}
			data-state={p.s.end?.kind ?? state.kind}
		>
			{state.kind === "sending" ? <SendProgress state={state} onStop={p.s.series.stop} /> : null}
			{state.kind === "ended" && shown ? (
				<SendEnd
					end={shown}
					summary={state.series.summary}
					account={p.account}
					steps={state.series.steps}
					results={state.results}
					onRest={p.s.rest}
					copy={END[p.action]}
				/>
			) : null}
			{state.kind !== "sending" && !shown ? p.body : null}
			<div className="flex justify-end">
				<ActionButton onClick={p.onClose}>{shown || handed ? "Close" : "Cancel"}</ActionButton>
			</div>
		</Modal>
	)
}

/** One unshield from as many of the account's labels as it takes, in even shares (the planner's "exit" rule). */
export function UnshieldLabelsDialog({ account, onClose }: { account: AztecAddress; onClose(): void }) {
	const { aztec, live } = useApp()
	const s = useLabelsSpend(account, "unshield")
	const facts = useFactsOf()
	const start = () => {
		const steps = s.steps()
		if (!steps || s.form.amount.amount === null) return
		const summary = [
			facts.amount(s.form.amount.amount),
			{ key: "from", term: "From", value: plural(labelsIn(steps), "label") },
			{ key: "to", term: "To", value: "Your public balance" },
		]
		const series: Series = { steps, summary }
		const on = bound(live, account, { fail: (code) => s.series.fail(series, code) })
		if (on) void s.series.start(series, (step, guard) => aztec.unshieldBatch(account, { sends: step.sends }, guard(on)))
	}
	const body = (
		<>
			<PlanAmount form={s.form} account={account} action="unshield" note={UNSHIELD_PUBLIC} />
			<ActionButton
				variant="primary"
				disabledReason={s.blocked}
				prompt={s.form.funds.ready ? s.form.amount.prompt : "Reading your labels"}
				onClick={start}
			>
				Unshield
			</ActionButton>
			{s.end?.kind === "failed" ? <FailedCallout {...s.end.failure} /> : null}
		</>
	)
	return (
		<LabelsShell
			account={account}
			action="unshield"
			s={s}
			title="Unshield"
			description="Moves an amount to your public balance on Aztec from as many of your labels as it takes. It carries no label there."
			body={body}
			onClose={onClose}
		/>
	)
}

/** An exit as fixed at Review: a refetch under it changes neither what it shows nor what it sends. */
interface ExitReviewed {
	payee: Address
	amount: bigint
	steps: SeriesStep[]
}

function ExitLabelsReview(p: { r: ExitReviewed; closed: string | undefined; onBack(): void; onConfirm(): void }) {
	const { r, onBack, onConfirm } = p
	const facts = useFactsOf()
	const tickets = ticketsIn(r.steps)
	const labels = labelsIn(r.steps)
	return (
		<div className="grid gap-3" data-testid="exit-review">
			<Facts
				facts={[
					{ key: "payee", term: "Payee on Ethereum", value: r.payee, mono: true },
					facts.amount(r.amount),
					{
						key: "tickets",
						term: "Tickets",
						value: tickets === labels ? `${tickets}, one per label` : `${tickets}, for ${labels} labels`,
					},
				]}
			/>
			<PlanPreview txs={r.steps.map((s) => s.sends)} />
			<p className="text-sm text-ink-2" data-testid="exit-public">
				{exitPublic(r.steps)}
			</p>
			<OwnerWarning payee={r.payee} />
			<p className="text-xs text-ink-3" data-testid="exit-collect-payer">
				{TICKETS_PAYER}
			</p>
			<div className="flex flex-wrap gap-2">
				<ActionButton onClick={onBack}>Back</ActionButton>
				<ActionButton variant="primary" disabledReason={p.closed} onClick={onConfirm}>
					Withdraw to Ethereum
				</ActionButton>
			</div>
		</div>
	)
}

/** One private exit from as many of the account's labels as it takes, in even shares (the planner's "exit" rule). */
export function ExitLabelsDialog({ account, onClose }: { account: AztecAddress; onClose(): void }) {
	const { aztec, live, addPayee } = useApp()
	const s = useLabelsSpend(account, "exitPrivate")
	const payee = usePayee()
	const [review, setReview] = useState<ExitReviewed | null>(null)
	const facts = useFactsOf()
	const toReview = () => {
		const steps = s.steps()
		if (!steps || !payee.payee || s.form.amount.amount === null) return
		s.series.reset()
		setReview({ payee: payee.payee, amount: s.form.amount.amount, steps })
	}
	const confirm = (r: ExitReviewed) => {
		const summary = [
			{ key: "payee", term: "Payee on Ethereum", value: r.payee, mono: true },
			facts.amount(r.amount),
			{ key: "tickets", term: "Tickets", value: String(ticketsIn(r.steps)) },
		]
		const series: Series = { steps: r.steps, summary }
		const on = bound(live, account, { fail: (code) => s.series.fail(series, code) })
		setReview(null)
		if (on)
			void s.series.start(series, (step, guard) =>
				aztec.exitPrivateBatch(
					account,
					{ payee: r.payee, sends: step.sends },
					listedAt(guard, on, () => addPayee(r.payee)),
				),
			)
	}
	const body = review ? (
		<ExitLabelsReview r={review} closed={s.closed} onBack={() => setReview(null)} onConfirm={() => confirm(review)} />
	) : (
		<>
			<PlanAmount form={s.form} account={account} action="exitPrivate" note={exitPublic(s.steps() ?? [])} />
			<PayeeField field={payee} />
			<ActionButton
				variant="primary"
				disabledReason={s.blocked}
				prompt={s.form.funds.ready ? (s.form.amount.prompt ?? payee.prompt) : "Reading your labels"}
				onClick={toReview}
			>
				Review
			</ActionButton>
			{s.end?.kind === "failed" ? <FailedCallout {...s.end.failure} /> : null}
		</>
	)
	return (
		<LabelsShell
			account={account}
			action="exitPrivate"
			s={s}
			title="Withdraw to Ethereum"
			description="Withdraws an amount to Ethereum from as many of your labels as it takes, without naming your Aztec account."
			body={
				<>
					<PublicWithdrawWarning account={account} />
					{body}
				</>
			}
			onClose={onClose}
		/>
	)
}
