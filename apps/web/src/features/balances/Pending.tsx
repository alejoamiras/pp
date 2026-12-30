import { useApp } from "../../app/context"
import type { ExpiredNotice, LandedNotice } from "../../app/useTx"
import { messageOf } from "../../data/errors"
import { STAGE_COPY } from "../../data/pending"
import type { AztecAddress } from "../../data/stack-types"
import type { TxAction } from "../../data/tx"
import { accountName } from "../../data/wallet/types"
import { ActionButton, Amount, Callout, formatAmount, plainAmount, StateBadge, shortHex } from "../../ui"

/** The status line's id: an action closed only by the send in flight points here rather than repeat why. */
export const TX_STATUS_ID = "aztec-tx-status"

/** `sharedReasonId` for a reason that is only the send in flight, which the status line already says. */
export const busyReasonId = (reason: string | undefined): string | undefined => (reason === messageOf("TX_BUSY") ? TX_STATUS_ID : undefined)

const TITLE: Record<TxAction, (amount: string) => string> = {
	transferPrivate: (a) => `Sending ${a} privately`,
	unshield: (a) => `Unshielding ${a}`,
	unshieldPublicNotes: (a) => `Unshielding ${a} from public notes`,
	shield: (a) => `Shielding ${a} into a public note`,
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

/** What each action that waits for finality after a revert is called in a notice. */
const NOTICE_NOUN: Partial<Record<TxAction, string>> = {
	unshield: "unshield",
	exitPrivate: "withdrawal",
	exitPublic: "withdrawal",
	shield: "shield",
	payRequest: "payment",
}

/** What the person does next once a send they took for failed has landed: never the same send again. */
function noticeNext(n: LandedNotice): string {
	if (n.action === "exitPrivate" || n.action === "exitPublic")
		return "Nothing needs sending again: collect it on Ethereum from Exits once its epoch is proven."
	if (n.action === "payRequest")
		return "Nothing needs paying again: it left your public balance, and the recipient finds it under Public notes."
	if (n.action === "shield")
		return n.recipient !== undefined && n.recipient !== n.from
			? "Nothing needs sending again: the recipient sees it under Public notes."
			: "Nothing needs sending again: it shows under Public notes."
	return "Nothing needs sending again: the amount went to your public balance."
}

/** The notice's text for `n`, whose amount is shown in `units`. */
export function noticeText(n: LandedNotice, units: string): string {
	const balances = n.read
		? "The balances here include it."
		: "Your balances here update once your wallet's read catches up; Refresh reads them again."
	return `Your ${NOTICE_NOUN[n.action] ?? "transaction"} of ${units} read as reverted, but a later block carried it: it landed. ${balances} ${noticeNext(n)}`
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
	unshieldPublicNotes: "unshield",
	shield: "shield",
	ragequit: "exit",
	exitPublic: "withdrawal",
	exitPrivate: "withdrawal",
	openRequest: "payment request",
	payRequest: "payment",
}

/** The actions whose transaction spends the label's private notes, which an expired attempt leaves unspent. */
const SPENDS_NOTES: ReadonlySet<TxAction> = new Set(["transferPrivate", "unshield", "ragequit", "exitPrivate"])

/**
 * The expiry notice's text for `n`, whose amount is shown in `units`. It names its one transaction: a send of
 * several steps can have landed the others, and another attempt over the same notes can have spent them.
 */
export function expiredText(n: ExpiredNotice, units: string): string {
	const what = n.action === "openRequest" ? "Your payment request" : `Your ${EXPIRED_NOUN[n.action]} of ${units}`
	const to = n.recipient ? ` to ${shortHex(n.recipient)}` : ""
	const notes = SPENDS_NOTES.has(n.action) ? " This attempt did not spend its input notes." : ""
	return `${what}${to}, transaction ${shortHex(n.txHash)}, was not included before its deadline, so it can no longer land and moved nothing.${notes} This covers that transaction only: check your balances before you send it again.`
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
