import { useApp } from "../../app/context"
import type { AztecAddress } from "../../data/stack-types"
import { changesOf } from "../../data/pending"
import type { LabelBalance } from "../../data/ports"
import { ActionButton, Callout, Field, LabelChip } from "../../ui"
import { SignerStop } from "../bridge/SignerStop"
import {
	ActionShell,
	AmountField,
	bound,
	FIRST_SEND,
	OwnAccounts,
	SpendCapNote,
	SpendWindowNote,
	useAction,
	useAmount,
	useFactsOf,
	useHeldIntent,
	useRecipient,
	useSendClosed,
	useSpendCap,
	HeldElsewhereWarning,
} from "./shared"

interface Props {
	account: AztecAddress
	balance: LabelBalance
	onClose(): void
}

/** A private transfer from this label alone, beside the panel's Send that picks the labels. */
export function LabelSendDialog({ account, balance, onClose }: Props) {
	const { aztec, tx, live, source } = useApp()
	const { to, setTo, recipient, error: toError, prompt: toPrompt } = useRecipient()
	const spend = useSpendCap(account, balance)
	const amount = useAmount(spend.max)
	const attempt = useHeldIntent(source.sendSeed, `${to}|${amount.text}`)
	const act = useAction(account)
	const facts = useFactsOf()
	const closed = useSendClosed(account)("transferPrivate")
	const send = () => {
		if (!recipient || amount.amount === null) return
		const a = { to: recipient, amount: amount.amount, label: balance.label }
		const summary = [facts.label(a.label), { key: "to", term: "To", value: a.to, mono: true }, facts.amount(a.amount)]
		const current = attempt()
		const on = bound(live, account, act)
		// A send to the same account moves nothing on this page.
		const changes = a.to === account ? [] : changesOf(a.amount, a)
		const r = { action: "transferPrivate", summary, amount: a.amount, changes, recipient } as const
		if (on) void act.send(r, (guard) => aztec.transferPrivate(account, a, guard({ ...on, live: current })))
	}
	return (
		<ActionShell
			title="Send from this label"
			description="Pays another Aztec account from this label alone. The label travels with the funds."
			action="send-label"
			state={act.state}
			onClose={onClose}
			done="The transfer is on Aztec. The recipient sees it under the same label."
		>
			<LabelChip label={balance.label} />
			<SignerStop />
			<HeldElsewhereWarning account={account} />
			<Field label="Recipient on Aztec" value={to} onValue={setTo} error={toError} />
			<OwnAccounts from={account} chosen={recipient} onPick={setTo} />
			<AmountField field={amount} />
			<SpendCapNote spend={spend} />
			{recipient && tx.isNewRecipient(account, recipient) ? (
				<Callout tone="attn" title="First send to this recipient">
					{FIRST_SEND}
				</Callout>
			) : null}
			<SpendWindowNote />
			<ActionButton
				variant="primary"
				disabledReason={closed ?? spend.blocked ?? undefined}
				prompt={toPrompt ?? amount.prompt}
				onClick={send}
			>
				Send
			</ActionButton>
		</ActionShell>
	)
}
