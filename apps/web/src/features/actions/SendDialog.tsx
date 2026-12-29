import { useQueryClient } from "@tanstack/react-query"
import { useState } from "react"
import type { AnswersAt } from "../../app/answers"
import { useApp } from "../../app/context"
import { sendNeedsSpendWallet } from "../../data/capabilities"
import { type PlanRule, planSend, type SendLimits, sendMax } from "../../data/send-plan"
import type { AztecAddress } from "../../data/stack-types"
import { ActionButton, Field, Modal, plainAmount } from "../../ui"
import { useSendReason } from "../balances/reasons"
import { SignerStop } from "../bridge/SignerStop"
import { type FundsFor, rereadForRest, useSendFunds } from "./send-funds"
import { MAX_TXS, sendChanges, sendStep, seriesEnd, stepsOf } from "./series"
import { FundsSkeleton, ReadFailed, RoomNote, SendEnd, SendPreview, SendProgress } from "./SendViews"
import {
	AmountField,
	bound,
	FailedCallout,
	HeldElsewhereWarning,
	OwnAccounts,
	useAmount,
	useFactsOf,
	useHeldIntent,
	useRecipient,
} from "./shared"
import { useSendSeries } from "./useSendSeries"

/**
 * The amount field and what it plans for `action`'s labels, packed and split by `rule` (a send's when absent); `room`
 * is null until every label is read, and before every read answered since `at`.
 */
export function usePlanForm(account: AztecAddress, at: AnswersAt | null, action: FundsFor = "transferPrivate", rule: PlanRule = "send") {
	const funds = useSendFunds(account, at, action)
	const limits: SendLimits = { maxTxs: MAX_TXS, rule }
	const room = funds.ready ? sendMax(funds.funds, limits) : null
	const amount = useAmount(room?.max ?? 0n)
	const planned = funds.ready && amount.amount !== null ? planSend(funds.funds, amount.amount, limits) : null
	return { funds, limits, room, amount, plan: planned && "txs" in planned ? planned : null }
}

export type PlanForm = ReturnType<typeof usePlanForm>

/** Everything the dialog keeps across a send: the form, so a failure or a remainder comes back to it filled. */
function useSendDialog(account: AztecAddress) {
	const { aztec, live, source } = useApp()
	const client = useQueryClient()
	const to = useRecipient()
	// A remainder is planned from reads started after its click, never from what was cached or out before.
	const [at, setAt] = useState<AnswersAt | null>(null)
	// Where the wallet seals the send, each transaction is one label's `transfer_private` under its own signed record.
	const form = usePlanForm(account, at, "transferPrivate", sendNeedsSpendWallet(source.deployment) ? "sealed" : "send")
	const attempt = useHeldIntent(source.sendSeed, `${to.to}|${form.amount.text}`)
	const series = useSendSeries(account)
	const facts = useFactsOf()
	const { state } = series
	const send = () => {
		const { plan, amount } = form
		const recipient = to.recipient
		if (!plan || !recipient || amount.amount === null) return
		const steps = stepsOf(plan.txs, sendChanges(account, recipient))
		const labels = steps.reduce((n, s) => n + s.sends.length, 0)
		const summary = [
			{ key: "to", term: "To", value: recipient, mono: true },
			facts.amount(amount.amount),
			{ key: "labels", term: "From", value: `${labels} label${labels === 1 ? "" : "s"}` },
		]
		const s = { steps, recipient, summary }
		// One hold for the whole series: a drop of the form, the account or the connection ends the steps not yet handed off.
		const current = attempt()
		const on = bound(live, account, { fail: (code) => series.fail(s, code) })
		if (on) void series.start(s, (step, guard) => sendStep(aztec, account, recipient, step.sends, guard({ ...on, live: current })))
	}
	const rest = (amount: bigint) => {
		series.reset()
		form.amount.setText(plainAmount(amount, source.deployment.decimals))
		setAt(rereadForRest(client, account))
	}
	return { to, form, series, send, rest, end: state.kind === "ended" ? seriesEnd(state.series.steps, state.results) : null }
}

type Dialog = ReturnType<typeof useSendDialog>

function AmountPart({ form, from, recipient }: { form: Dialog["form"]; from: AztecAddress; recipient: AztecAddress | null }) {
	const { funds, room } = form
	if (!funds.ready && funds.failed) return <ReadFailed status={funds.status} account={from} />
	if (!funds.ready || !room) return <FundsSkeleton status={funds.ready ? "" : funds.status} paused={!funds.ready && funds.paused} />
	return (
		<>
			<AmountField field={form.amount} />
			<RoomNote funds={funds} room={room} limits={form.limits} />
			{form.plan ? <SendPreview plan={form.plan} from={from} recipient={recipient} /> : null}
		</>
	)
}

function SendForm({ account, d }: { account: AztecAddress; d: Dialog }) {
	const { to, form, end } = d
	const unread = !form.funds.ready && form.funds.failed ? form.funds.status : undefined
	const closed = useSendReason()() ?? unread ?? (form.room?.max === 0n ? "No label can pay now." : undefined)
	return (
		<>
			<SignerStop />
			<HeldElsewhereWarning account={account} />
			<Field label="Recipient on Aztec" value={to.to} onValue={to.setTo} error={to.error} />
			<OwnAccounts from={account} chosen={to.recipient} onPick={to.setTo} />
			<AmountPart form={form} from={account} recipient={to.recipient} />
			<ActionButton
				variant="primary"
				disabledReason={closed}
				prompt={form.funds.ready ? (to.prompt ?? form.amount.prompt) : "Reading your labels"}
				onClick={d.send}
			>
				Send
			</ActionButton>
			{end?.kind === "failed" ? <FailedCallout {...end.failure} /> : null}
		</>
	)
}

/**
 * One private send from as many of the account's labels as it takes: the fewest labels, largest first, as many
 * to a transaction as the nullifier rule admits, and up to `MAX_TXS` transactions, each one wallet approval.
 */
export function SendDialog({ account, onClose }: { account: AztecAddress; onClose(): void }) {
	const d = useSendDialog(account)
	const { state } = d.series
	const shown = d.end && d.end.kind !== "failed" ? d.end : null
	const handed = state.kind === "sending" && state.stage !== "preparing"
	return (
		<Modal
			open
			onOpenChange={(o) => !o && onClose()}
			title="Send privately"
			description="Pays another Aztec account from as many of your labels as it takes. Each part keeps its label."
			data-testid="action-dialog"
			data-action="send"
			data-state={d.end?.kind ?? state.kind}
		>
			{state.kind === "sending" ? <SendProgress state={state} onStop={d.series.stop} /> : null}
			{state.kind === "ended" && shown ? (
				<SendEnd
					end={shown}
					summary={state.series.summary}
					account={account}
					steps={state.series.steps}
					results={state.results}
					onRest={d.rest}
				/>
			) : null}
			{state.kind !== "sending" && !shown ? <SendForm account={account} d={d} /> : null}
			<div className="flex justify-end">
				<ActionButton onClick={onClose}>{shown || handed ? "Close" : "Cancel"}</ActionButton>
			</div>
		</Modal>
	)
}
