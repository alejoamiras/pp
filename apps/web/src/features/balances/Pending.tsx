import { useApp } from "../../app/context"
import type { ExpiredNotice, LandedNotice } from "../../app/useTx"
import { messageOf } from "../../data/errors"
import { STAGE_COPY } from "../../data/pending"
import type { AztecAddress } from "../../data/stack-types"
import type { HeldAction, TxAction } from "../../data/tx"
import { accountName } from "../../data/wallet/types"
import { ActionButton, Amount, Callout, formatAmount, plainAmount, StateBadge, shortHex } from "../../ui"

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
	openRequest: () => "Opening a payment request",
	payRequest: (a) => `Paying ${a} into a request`,
}

/**
 * The send in flight from this page, from the click until its balances are read again; `account` is the
 * one on screen. A send from an account the current connection does not share shows no details.
 */
export function TxStatus({ account }: { account: AztecAddress }) {
	const { source, tx, connection } = useApp()
	const a = tx.activity
	if (a === null) return null
	const { decimals, symbol } = source.deployment
	const what = TITLE[a.action](`${formatAmount(a.amount, decimals)} ${symbol}`)
	const title =
		connection === null || !connection.accounts.includes(a.from)
			? "Your last Aztec transaction is still out"
			: a.from === account
				? what
				: `${what} from ${accountName(connection, a.from)}`
	const waits = a.stage === "included" ? "until your balances are read" : "until it lands"
	return (
		<div id={TX_STATUS_ID} data-testid="tx-status" data-stage={a.stopped ? "stopped" : a.stage}>
			{a.stopped ? (
				<Callout tone="wait" busy role="status" title="Cancelling your last Aztec action">
					Other Aztec actions wait until the read it started returns.
				</Callout>
			) : (
				<Callout tone="wait" busy role="status" title={title}>
					{STAGE_COPY[a.stage].title}. Other Aztec actions wait {waits}.
				</Callout>
			)}
		</div>
	)
}

const SENT_NOTHING = "Nothing needs sending again"
const COLLECT_IT = `${SENT_NOTHING}: collect it on Ethereum from Exits once its epoch is proven.`

/** What each held action is called in a notice, and what the person does next: never the same send again. */
const NOTICE = {
	shield: {
		noun: "shield",
		next: (n: LandedNotice) =>
			n.recipient !== undefined && n.recipient !== n.from
				? `${SENT_NOTHING}: the recipient sees a new label that reads Not enabled yet until the allow list includes it.`
				: `${SENT_NOTHING}: the new label reads Not enabled yet until the allow list includes it.`,
	},
	unshield: { noun: "unshield", next: () => `${SENT_NOTHING}: the amount went to your public balance.` },
	exitPrivate: { noun: "withdrawal", next: () => COLLECT_IT },
	exitPublic: { noun: "withdrawal", next: () => COLLECT_IT },
	payRequest: { noun: "payment", next: () => "Nothing needs paying again: the recipient's wallet finds the payment." },
} satisfies Record<HeldAction, { noun: string; next(n: LandedNotice): string }>

/** The notice's text for `n`, whose amount is shown in `units`. */
export function noticeText(n: LandedNotice, units: string): string {
	const balances = n.read
		? "The balances here include it."
		: "Your balances here update once your wallet's read catches up; Refresh reads them again."
	const words = NOTICE[n.action]
	return `Your ${words.noun} of ${units} read as reverted, but a later block carried it: it landed. ${balances} ${words.next(n)}`
}

/**
 * Each send from `account` that read reverted and landed later while no dialog showed it, until dismissed or
 * the page reloads: someone who closed the dialog believing it failed would otherwise send it twice.
 */
export function LandedNotices({ account }: { account: AztecAddress }) {
	const { source, tx } = useApp()
	const { decimals, symbol } = source.deployment
	return tx.notices
		.filter((n) => n.from === account)
		.map((n) => (
			<div key={n.txHash} data-testid="landed-notice">
				<Callout tone="ok" title="It landed after all" role="status">
					<p>{noticeText(n, `${plainAmount(n.amount, decimals)} ${symbol}`)}</p>
					<div className="mt-2">
						<ActionButton onClick={() => tx.dismiss(n.txHash)}>Dismiss</ActionButton>
					</div>
				</Callout>
			</div>
		))
}

/** What each action is called in an expiry notice. */
const EXPIRED_NOUN: Record<TxAction, string> = {
	transferPrivate: "send",
	unshield: "unshield",
	shield: "shield",
	ragequit: "exit",
	exitPublic: "withdrawal",
	exitPrivate: "withdrawal",
	openRequest: "payment request",
	payRequest: "payment",
}

/**
 * The expiry notice's text for `n`, whose amount is shown in `units`. It names its one transaction: a send of
 * several steps can have landed the others.
 */
export function expiredText(n: ExpiredNotice, units: string): string {
	const what = n.action === "openRequest" ? "Your payment request" : `Your ${EXPIRED_NOUN[n.action]} of ${units}`
	const to = n.recipient ? ` to ${shortHex(n.recipient)}` : ""
	return `${what}${to}, transaction ${shortHex(n.txHash)}, was not included before its deadline, so it can no longer land and moved nothing. This covers that transaction only: check your balances before you send it again.`
}

/** Each held send from `account` a Refresh found expired, until dismissed or the page reloads. */
export function ExpiredNotices({ account }: { account: AztecAddress }) {
	const { source, tx } = useApp()
	const { decimals, symbol } = source.deployment
	return tx.expired
		.filter((n) => n.from === account)
		.map((n) => (
			<div key={n.txHash} data-testid="expired-notice">
				<Callout tone="attn" title="It expired" role="status">
					<p>{expiredText(n, `${plainAmount(n.amount, decimals)} ${symbol}`)}</p>
					<div className="mt-2">
						<ActionButton onClick={() => tx.dismiss(n.txHash)}>Dismiss</ActionButton>
					</div>
				</Callout>
			</div>
		))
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
