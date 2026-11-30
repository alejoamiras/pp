import { useApp } from "../../app/context"
import { messageOf } from "../../data/errors"
import { STAGE_COPY } from "../../data/pending"
import type { AztecAddress } from "../../data/stack-types"
import type { TxAction } from "../../data/tx"
import { Amount, Callout, formatAmount, StateBadge, shortHex } from "../../ui"

/** The status line's id: an action closed only by the send in flight points here rather than repeat why. */
export const TX_STATUS_ID = "aztec-tx-status"

/** `sharedReasonId` for a reason that is only the send in flight, which the status line already says. */
export const busyReasonId = (reason: string | undefined): string | undefined => (reason === messageOf("TX_BUSY") ? TX_STATUS_ID : undefined)

const TITLE: Record<TxAction, (amount: string) => string> = {
	transferPrivate: (a) => `Sending ${a} privately`,
	unshield: (a) => `Unshielding ${a}`,
	shield: (a) => `Shielding ${a} into a new label`,
	ragequit: (a) => `Leaving to Ethereum with ${a}`,
	exitPublic: (a) => `Withdrawing ${a} to Ethereum`,
	exitPrivate: (a) => `Withdrawing ${a} to Ethereum`,
}

/** The send in flight from this page, from the click until its balances are read again; `account` is the one on screen. */
export function TxStatus({ account }: { account: AztecAddress }) {
	const { source, tx } = useApp()
	const a = tx.activity
	if (a === null) return null
	const { decimals, symbol } = source.deployment
	const what = TITLE[a.action](`${formatAmount(a.amount, decimals)} ${symbol}`)
	return (
		<div id={TX_STATUS_ID} data-testid="tx-status" data-stage={a.stopped ? "stopped" : a.stage}>
			{a.stopped ? (
				<Callout tone="wait" busy role="status" title="Cancelling your last Aztec action">
					Other Aztec actions wait until the read it started returns.
				</Callout>
			) : (
				<Callout tone="wait" busy role="status" title={a.from === account ? what : `${what} from ${shortHex(a.from)}`}>
					{STAGE_COPY[a.stage].title}. Other Aztec actions wait until it lands.
				</Callout>
			)}
		</div>
	)
}

/** A balance with its pending change applied and marked; plain when nothing is pending. */
export function PendingAmount({ value, delta }: { value: bigint; delta: bigint }) {
	const { source } = useApp()
	const { decimals, symbol } = source.deployment
	const shown = value + delta
	return (
		<span className="inline-flex flex-wrap items-center justify-end gap-2" data-pending={delta === 0n ? undefined : delta.toString()}>
			{delta === 0n ? null : (
				<StateBadge tone="wait">{`${delta > 0n ? "+" : "−"}${formatAmount(delta > 0n ? delta : -delta, decimals)} pending`}</StateBadge>
			)}
			<Amount value={shown > 0n ? shown : 0n} decimals={decimals} symbol={symbol} />
		</span>
	)
}

/** The label a pending shield creates, unknown until it is read: a dashed row with no chip and no actions. */
export function NewLabelPending({ delta }: { delta: bigint }) {
	return (
		<li data-testid="new-label-pending" className="grid gap-2 rounded-row border border-dashed border-edge px-3 py-2.5">
			<div className="flex flex-wrap items-center justify-between gap-2.5">
				<span className="text-meta font-semibold text-ink-2">New label</span>
				<PendingAmount value={0n} delta={delta} />
			</div>
			<p className="text-xs text-ink-3">It shows with its own label once the shield lands and the page reads it.</p>
		</li>
	)
}
