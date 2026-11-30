import { useApp } from "../../app/context"
import { pendingDelta } from "../../data/pending"
import { ActionButton } from "../../ui"
import { busyReasonId, PendingAmount } from "./Pending"
import { useActionReason } from "./reasons"

export type PublicAction = "shield" | "withdraw"

/** The public balance carries no label; `amount` is `undefined` while unread or not granted. */
export function PublicRow({ amount, onAction }: { amount: bigint | undefined; onAction(kind: PublicAction, amount: bigint): void }) {
	const { tx, connection } = useApp()
	const reasonOf = useActionReason()
	const delta = pendingDelta(tx.activity, connection?.accounts[0] ?? null, "public")
	const unread = amount === undefined ? "Your public balance has not been read yet." : undefined
	const empty = amount === 0n ? "Your public balance is empty." : undefined
	const shieldReason = reasonOf("shield") ?? unread ?? empty
	const withdrawReason = reasonOf("exitPublic") ?? unread ?? empty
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
				<span className="ml-auto self-center">
					{amount === undefined ? <span className="text-ink-3">—</span> : <PendingAmount value={amount} delta={delta} />}
				</span>
			</div>
			<p className="text-xs text-ink-3">
				Shield creates a new label that waits for approval. Withdrawing from here shows no label on Ethereum.
			</p>
		</div>
	)
}
