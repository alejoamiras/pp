import { useQueryClient } from "@tanstack/react-query"
import { useState } from "react"
import { useApp } from "../../app/context"
import { ALLOW_LIST_KEY } from "../../app/queries"
import { planSend, sendMax } from "../../data/send-plan"
import type { AztecAddress } from "../../data/stack-types"
import { ActionButton, Bone, Callout, Field, Loading, Modal, plainAmount } from "../../ui"
import { useActionReason } from "../balances/reasons"
import { useSendFunds } from "./send-funds"
import { MAX_TXS, seriesEnd, stepsOf } from "./series"
import { RoomNote, SendEnd, SendPreview, SendProgress } from "./SendViews"
import { AmountField, bound, FailedCallout, OwnAccounts, useAmount, useFactsOf, useRecipient } from "./shared"
import { useSendSeries } from "./useSendSeries"

/** The amount field and what it plans; `room` is null until every label is read, and before every read answered since `since`. */
function useSendForm(account: AztecAddress, since: number | null) {
	const { aztec } = useApp()
	const funds = useSendFunds(account, since)
	const limits = { labelsPerTx: aztec.labelsPerTx, maxTxs: MAX_TXS }
	const room = funds.ready ? sendMax(funds.funds, limits) : null
	const amount = useAmount(room?.max ?? 0n)
	const planned = funds.ready && amount.amount !== null ? planSend(funds.funds, amount.amount, limits) : null
	return { funds, limits, room, amount, plan: planned && "txs" in planned ? planned : null }
}

/** Everything the dialog keeps across a send: the form, so a failure or a remainder comes back to it filled. */
function useSendDialog(account: AztecAddress) {
	const { aztec, live, source } = useApp()
	const client = useQueryClient()
	const to = useRecipient()
	// A remainder is planned from reads that answered after its click, never from what was cached before.
	const [since, setSince] = useState<number | null>(null)
	const form = useSendForm(account, since)
	const series = useSendSeries(account)
	const facts = useFactsOf()
	const { state } = series
	const send = () => {
		const { plan, amount } = form
		const recipient = to.recipient
		if (!plan || !recipient || amount.amount === null) return
		const steps = stepsOf(plan.txs, account, recipient)
		const labels = steps.reduce((n, s) => n + s.sends.length, 0)
		const summary = [
			{ key: "to", term: "To", value: recipient, mono: true },
			facts.amount(amount.amount),
			{ key: "labels", term: "From", value: `${labels} label${labels === 1 ? "" : "s"}` },
		]
		const s = { steps, recipient, summary }
		const on = bound(live, account, { fail: (code) => series.fail(s, code) })
		if (on) void series.start(s, (step, guard) => aztec.transferBatch(account, { to: recipient, sends: step.sends }, guard(on)))
	}
	const rest = (amount: bigint) => {
		series.reset()
		form.amount.setText(plainAmount(amount, source.deployment.decimals))
		setSince(Date.now())
		// Cancels a read still out, so an answer counted after the click comes from a read started after it.
		void client.invalidateQueries({ queryKey: ["aztec", account] })
		void client.invalidateQueries({ queryKey: [ALLOW_LIST_KEY] })
	}
	return { to, form, series, send, rest, end: state.kind === "ended" ? seriesEnd(state.series.steps, state.results) : null }
}

type Dialog = ReturnType<typeof useSendDialog>

function FundsSkeleton({ status, paused }: { status: string; paused: boolean }) {
	return (
		<Loading status={status} paused={paused}>
			<li className="grid gap-2">
				<Bone className="h-3 w-24" />
				<Bone box className="h-9 w-full" />
				<Bone className="h-3 w-40" />
			</li>
		</Loading>
	)
}

function ReadFailed({ status, account }: { status: string; account: AztecAddress }) {
	const client = useQueryClient()
	return (
		<Callout tone="bad" title="We could not read your labels" role="alert">
			<p>{status}</p>
			<div className="mt-2">
				<ActionButton onClick={() => void client.refetchQueries({ queryKey: ["aztec", account] })}>Try again</ActionButton>
			</div>
		</Callout>
	)
}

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
	const closed = useActionReason()("transferPrivate") ?? unread ?? (form.room?.max === 0n ? "No label can pay now." : undefined)
	return (
		<>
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
 * One private send from as many of the account's labels as it takes: the fewest labels, largest first,
 * up to the port's `labelsPerTx` per transaction and `MAX_TXS` transactions, each one wallet approval.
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
				<SendEnd end={shown} account={account} steps={state.series.steps} results={state.results} onRest={d.rest} />
			) : null}
			{state.kind !== "sending" && !shown ? <SendForm account={account} d={d} /> : null}
			<div className="flex justify-end">
				<ActionButton onClick={onClose}>{shown || handed ? "Close" : "Cancel"}</ActionButton>
			</div>
		</Modal>
	)
}
