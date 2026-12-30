import { useApp } from "../../app/context"
import { offersExits } from "../../data/capabilities"
import { pendingDelta } from "../../data/pending"
import { ActionButton } from "../../ui"
import { busyReasonId, PendingAmount } from "./Pending"
import { DEPLOYMENT_READ_MISMATCH, deploymentRefused, useActionReason } from "./reasons"

export type PublicAction = "shield" | "withdraw" | "pay-request"

/** The public balance carries no label; `amount` is `undefined` while unread or not granted, and `readError` set once its first read failed. */
export function PublicRow({
	amount,
	readError,
	onAction,
}: {
	amount: bigint | undefined
	readError?: unknown
	onAction(kind: PublicAction, amount: bigint): void
}) {
	const { tx, aztecAccount, source } = useApp()
	const reasonOf = useActionReason()
	const delta = pendingDelta(tx.activity, aztecAccount, "public")
	const unread =
		amount !== undefined
			? undefined
			: readError === undefined
				? "Your public balance has not been read yet."
				: deploymentRefused(readError)
					? `Your public balance could not be read. ${DEPLOYMENT_READ_MISMATCH}`
					: "Your public balance could not be read. Check that your Aztec wallet is open and unlocked; the page reads again by itself."
	const empty = amount === 0n ? "Your public balance is empty." : undefined
	const shieldReason = reasonOf("shield") ?? unread ?? empty
	const withdrawReason = reasonOf("exitPublic") ?? unread ?? empty
	const payReason = reasonOf("payRequest") ?? unread ?? empty
	return (
		<div data-testid="public-row" className="grid gap-2 rounded-row border border-edge bg-glass-2 px-3 py-2.5">
			{/* No chip: the section heading says it is public, and only a label gets one. The amount keeps the label rows' right edge. */}
			<div className="flex flex-wrap items-start gap-1.5">
				<ActionButton
					variant="primary"
					disabledReason={shieldReason}
					sharedReasonId={busyReasonId(shieldReason)}
					onClick={() => onAction("shield", amount ?? 0n)}
				>
					Shield
				</ActionButton>
				<ActionButton
					disabledReason={withdrawReason}
					sharedReasonId={busyReasonId(withdrawReason)}
					onClick={() => onAction("withdraw", amount ?? 0n)}
				>
					Withdraw to Ethereum
				</ActionButton>
				<ActionButton
					disabledReason={payReason}
					sharedReasonId={busyReasonId(payReason)}
					onClick={() => onAction("pay-request", amount ?? 0n)}
				>
					Pay a request
				</ActionButton>
				<span className="ml-auto self-center">
					{amount === undefined ? <span className="text-ink-3">—</span> : <PendingAmount value={amount} delta={delta} />}
				</span>
			</div>
			<p className="text-xs text-ink-3">
				Shield creates a public note under a new label.
				{offersExits(source.deployment) ? " Withdrawing from here shows no label on Ethereum." : ""} Paying a request shows your
				address and the amount, never the recipient.
			</p>
		</div>
	)
}
