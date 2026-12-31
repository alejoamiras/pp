import { useApp } from "../../app/context"
import { useBalances } from "../../app/queries"
import type { AztecAddress } from "../../data/stack-types"
import type { HomeAction } from "../balances/AztecPanel"
import type { LabelAction } from "../balances/LabelRow"
import { LabelExitDialog, RagequitDialog } from "./ExitDialogs"
import { ExitLabelsDialog } from "./LabelsDialogs"
import { SendDialog } from "./SendDialog"
import { LabelSendDialog } from "./SpendDialogs"

type LabelHomeAction = Extract<HomeAction, { kind: LabelAction }>
type DialogProps<A> = { account: AztecAddress; action: A; onClose(): void }

/** The dialog for one Home action, from `account`: the one the panel showed when the action was clicked. */
export function ActionDialogs({ account, action, onClose }: { account: AztecAddress; action: HomeAction; onClose(): void }) {
	if ("label" in action) return <LabelActionDialog account={account} action={action} onClose={onClose} />
	if (action.kind === "send") return <SendDialog account={account} onClose={onClose} />
	return <ExitLabelsDialog account={account} onClose={onClose} />
}

/**
 * What a balance query lets an open dialog spend. The Home panel's own query is read on every render,
 * so funds that arrive or leave move the dialog's cap at the next refetch; a read the wallet refused,
 * or one whose last attempt failed, leaves nothing to spend until a read succeeds.
 */
const spendable = <T,>(q: { data: T | undefined; isError: boolean }, refused: boolean) => (refused || q.isError ? undefined : q.data)

/** Observes the label balances only, so opening it reads nothing it does not spend from. */
function LabelActionDialog({ account, action, onClose }: DialogProps<LabelHomeAction>) {
	const { aztec, refusal } = useApp()
	const refused = refusal("balances") !== null
	const listed = spendable(useBalances(aztec, account, !refused), refused)
	const { label } = action
	const balance = { label, balance: listed?.find((b) => b.label === label)?.balance ?? 0n }
	switch (action.kind) {
		case "send-label":
			return <LabelSendDialog account={account} balance={balance} onClose={onClose} />
		case "ragequit":
			return <RagequitDialog account={account} balance={balance} onClose={onClose} />
		case "exit":
			return <LabelExitDialog account={account} balance={balance} onClose={onClose} />
	}
}
