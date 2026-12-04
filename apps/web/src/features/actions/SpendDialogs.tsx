import { useApp } from "../../app/context"
import type { AztecAddress } from "../../data/stack-types"
import { changesOf } from "../../data/pending"
import type { LabelBalance } from "../../data/ports"
import { ActionButton, Callout, Field, LabelChip } from "../../ui"
import {
	ActionShell,
	AmountField,
	bound,
	FIRST_SEND,
	OwnAccounts,
	SpendCapNote,
	useAction,
	useAmount,
	useFactsOf,
	useRecipient,
	useSendClosed,
	useSpendCap,
	LabelRoomWarning,
} from "./shared"

export const SHIELD_ELSEWHERE =
	"The first payment from this account to an address shows on chain that this account paid it, to anyone who knows that address. Shielding to this account, then sending privately in a second, separate transaction, avoids that link, though the recipient can still narrow the label to the shields approved with it."

interface Props {
	account: AztecAddress
	balance: LabelBalance
	onClose(): void
}

/** A private transfer from this label alone, beside the panel's Send that picks the labels. */
export function LabelSendDialog({ account, balance, onClose }: Props) {
	const { aztec, tx, live } = useApp()
	const { to, setTo, recipient, error: toError, prompt: toPrompt } = useRecipient()
	const spend = useSpendCap(account, balance)
	const amount = useAmount(spend.max)
	const act = useAction(account)
	const facts = useFactsOf()
	const closed = useSendClosed(account)("transferPrivate")
	const send = () => {
		if (!recipient || amount.amount === null) return
		const a = { to: recipient, amount: amount.amount, label: balance.label }
		const summary = [facts.label(a.label), { key: "to", term: "To", value: a.to, mono: true }, facts.amount(a.amount)]
		const on = bound(live, account, act)
		// A send to the same account moves nothing on this page.
		const changes = a.to === account ? [] : changesOf("transferPrivate", a.amount, a)
		const r = { action: "transferPrivate", summary, amount: a.amount, changes, recipient } as const
		if (on) void act.send(r, (guard) => aztec.transferPrivate(account, a, guard(on)))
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
			<Field label="Recipient on Aztec" value={to} onValue={setTo} error={toError} />
			<OwnAccounts from={account} chosen={recipient} onPick={setTo} />
			<AmountField field={amount} />
			<SpendCapNote spend={spend} />
			{recipient && tx.isNewRecipient(account, recipient) ? (
				<Callout tone="attn" title="First send to this recipient">
					{FIRST_SEND}
				</Callout>
			) : null}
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

/** Moves part of a label's balance to the account's public balance, which carries no label. */
export function UnshieldDialog({ account, balance, onClose }: Props) {
	const { aztec, live } = useApp()
	const spend = useSpendCap(account, balance)
	const amount = useAmount(spend.max)
	const act = useAction(account)
	const facts = useFactsOf()
	const closed = useSendClosed(account)("unshield")
	const send = () => {
		if (amount.amount === null) return
		const a = { amount: amount.amount, label: balance.label }
		const summary = [facts.label(a.label), facts.amount(a.amount), { key: "to", term: "To", value: "Your public balance" }]
		const on = bound(live, account, act)
		const r = { action: "unshield", summary, amount: a.amount, changes: changesOf("unshield", a.amount, a) } as const
		if (on) void act.send(r, (guard) => aztec.unshield(account, a, guard(on)))
	}
	return (
		<ActionShell
			title="Unshield"
			description="Moves part of this label's balance to your public balance on Aztec, where it carries no label."
			action="unshield"
			state={act.state}
			onClose={onClose}
			done="Unshielded. The amount is in your public balance; withdraw it to Ethereum from there."
		>
			<LabelChip label={balance.label} />
			<AmountField field={amount} />
			<SpendCapNote spend={spend} />
			<LabelRoomWarning
				label={balance.label}
				max={spend.max}
				field={amount}
				shows="The credit to your public balance shows it,"
				offer="Unshield"
			/>
			<ActionButton variant="primary" disabledReason={closed ?? spend.blocked ?? undefined} prompt={amount.prompt} onClick={send}>
				Unshield
			</ActionButton>
		</ActionShell>
	)
}

/** Moves public balance into a new private label, which waits for approval, for this account or another. */
export function ShieldDialog({ account, amount: available, onClose }: { account: AztecAddress; amount: bigint; onClose(): void }) {
	const { aztec, live } = useApp()
	const { to, setTo, recipient, error: toError, prompt: toPrompt } = useRecipient(account)
	const amount = useAmount(available)
	const act = useAction(account)
	const facts = useFactsOf()
	const closed = useSendClosed(account)("shield")
	const other = recipient !== null && recipient !== account
	const send = () => {
		const value = amount.amount
		if (!recipient || value === null) return
		const summary = [
			facts.amount(value),
			other ? { key: "to", term: "To", value: recipient, mono: true } : { key: "to", term: "To", value: "This account" },
			{ key: "into", term: "Into", value: "A new private label" },
		]
		const on = bound(live, account, act)
		const changes = changesOf("shield", value).filter((c) => !other || c.kind !== "new-label")
		const r = { action: "shield", summary, amount: value, changes, recipient } as const
		if (on) void act.send(r, (guard) => aztec.shield(account, { to: recipient, amount: value }, guard(on)))
	}
	return (
		<ActionShell
			title="Shield"
			description="Moves public balance into a new private label. The label cannot be sent or unshielded until the allow list approves it; leaving to Ethereum never waits for the list."
			action="shield"
			state={act.state}
			onClose={onClose}
			done={({ request }) =>
				request.recipient !== account
					? "Shielded. The recipient sees a new label that reads Not enabled yet until the allow list includes it."
					: "Shielded. The new label reads Not enabled yet until the allow list includes it, then Enabled."
			}
		>
			<Field label="To on Aztec" value={to} onValue={setTo} error={toError} hint="This account unless you choose another." />
			<OwnAccounts from={account} chosen={recipient} onPick={setTo} legend="Or shield to one of your other accounts:" />
			<AmountField field={amount} />
			{other ? (
				<Callout tone="attn" title="This payment can be linked to this account">
					{SHIELD_ELSEWHERE}
				</Callout>
			) : null}
			<ActionButton variant="primary" disabledReason={closed} prompt={toPrompt ?? amount.prompt} onClick={send}>
				Shield
			</ActionButton>
		</ActionShell>
	)
}
