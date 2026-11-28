import { useApp } from "../../app/context"
import { useBalances, usePublicBalance } from "../../app/queries"
import type { LabelBalance } from "../../data/ports"
import type { AztecAddress } from "../../data/stack-types"
import type { HomeAction } from "../balances/AztecPanel"
import { LabelExitDialog, RagequitDialog, WithdrawDialog } from "./ExitDialogs"
import { SendDialog, ShieldDialog, UnshieldDialog } from "./SpendDialogs"

/** The dialog for one Home action, from the connected Aztec account; nothing opens without one. */
export function ActionDialogs({ action, onClose }: { action: HomeAction; onClose(): void }) {
	const { connection } = useApp()
	const account = connection?.accounts[0]
	if (!account) return null
	return <ActionDialog account={account} action={action} onClose={onClose} />
}

/**
 * Reads what the action can spend from the queries the Home panel shows, on every render, so funds that
 * arrive or leave while the dialog is open move its cap at the next refetch. A label no longer listed,
 * and a read the wallet refused, have nothing to spend.
 */
function ActionDialog({ account, action, onClose }: { account: AztecAddress; action: HomeAction; onClose(): void }) {
	const { aztec, refusal } = useApp()
	const labelsRefused = refusal("balances") !== null
	const publicRefused = refusal("publicBalance") !== null
	const labels = useBalances(aztec, account, !labelsRefused).data
	const pub = usePublicBalance(aztec, account, !publicRefused).data
	const live = (label: bigint, origin: LabelBalance["origin"]): LabelBalance => ({
		label,
		origin,
		balance: (labelsRefused ? undefined : labels?.find((b) => b.label === label && b.origin === origin)?.balance) ?? 0n,
	})
	const amount = (publicRefused ? undefined : pub) ?? 0n
	switch (action.kind) {
		case "send":
			return <SendDialog account={account} balance={live(action.label, action.origin)} onClose={onClose} />
		case "unshield":
			return <UnshieldDialog account={account} balance={live(action.label, action.origin)} onClose={onClose} />
		case "ragequit":
			return <RagequitDialog account={account} balance={live(action.label, action.origin)} onClose={onClose} />
		case "shield":
			return <ShieldDialog account={account} amount={amount} onClose={onClose} />
		case "withdraw":
			return <WithdrawDialog account={account} amount={amount} onClose={onClose} />
		case "exit":
			return <LabelExitDialog account={account} balance={live(action.label, action.origin)} onClose={onClose} />
	}
}
