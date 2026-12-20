import { useApp } from "../../app/context"
import { useBalances, usePublicBalance, usePublicNotes } from "../../app/queries"
import type { AztecAddress } from "../../data/stack-types"
import type { HomeAction } from "../balances/AztecPanel"
import type { LabelAction } from "../balances/LabelRow"
import { LabelExitDialog, RagequitDialog, WithdrawDialog } from "./ExitDialogs"
import { ExitLabelsDialog, UnshieldLabelsDialog } from "./LabelsDialogs"
import { PayRequestDialog, RequestDialog } from "./RequestDialogs"
import { SendDialog } from "./SendDialog"
import { LabelSendDialog, ShieldDialog, UnshieldDialog, UnshieldPublicNotesDialog } from "./SpendDialogs"

type LabelHomeAction = Extract<HomeAction, { kind: LabelAction }>
type PublicNoteHomeAction = Extract<HomeAction, { kind: "unshield-public-notes" }>
type PublicHomeAction = Exclude<
	HomeAction,
	{ label: bigint } | { kind: "send" } | { kind: "unshield-labels" } | { kind: "exit-labels" } | { kind: "request" }
>
type DialogProps<A> = { account: AztecAddress; action: A; onClose(): void }

/** The dialog for one Home action, from `account`: the one the panel showed when the action was clicked. */
export function ActionDialogs({ account, action, onClose }: { account: AztecAddress; action: HomeAction; onClose(): void }) {
	if (action.kind === "unshield-public-notes") return <PublicNoteActionDialog account={account} action={action} onClose={onClose} />
	if ("label" in action) return <LabelActionDialog account={account} action={action} onClose={onClose} />
	if (action.kind === "send") return <SendDialog account={account} onClose={onClose} />
	if (action.kind === "unshield-labels") return <UnshieldLabelsDialog account={account} onClose={onClose} />
	if (action.kind === "exit-labels") return <ExitLabelsDialog account={account} onClose={onClose} />
	if (action.kind === "request") return <RequestDialog account={account} onClose={onClose} />
	return <PublicActionDialog account={account} action={action} onClose={onClose} />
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
		case "unshield":
			return <UnshieldDialog account={account} balance={balance} onClose={onClose} />
		case "ragequit":
			return <RagequitDialog account={account} balance={balance} onClose={onClose} />
		case "exit":
			return <LabelExitDialog account={account} balance={balance} onClose={onClose} />
	}
}

/** Observes the public notes only: they are a set apart, which no label action reads. */
function PublicNoteActionDialog({ account, action, onClose }: DialogProps<PublicNoteHomeAction>) {
	const { aztec, refusal } = useApp()
	const refused = refusal("publicNotes") !== null
	const listed = spendable(usePublicNotes(aztec, account, !refused), refused)
	const balance = { label: action.label, balance: listed?.find((b) => b.label === action.label)?.balance ?? 0n }
	return <UnshieldPublicNotesDialog account={account} balance={balance} onClose={onClose} />
}

/** Observes the public balance only. */
function PublicActionDialog({ account, action, onClose }: DialogProps<PublicHomeAction>) {
	const { aztec, refusal } = useApp()
	const refused = refusal("publicBalance") !== null
	const amount = spendable(usePublicBalance(aztec, account, !refused), refused) ?? 0n
	if (action.kind === "pay-request") return <PayRequestDialog account={account} amount={amount} onClose={onClose} />
	return action.kind === "shield" ? (
		<ShieldDialog account={account} amount={amount} onClose={onClose} />
	) : (
		<WithdrawDialog account={account} amount={amount} onClose={onClose} />
	)
}
