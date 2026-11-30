import { useState } from "react"
import { useApp } from "../../app/context"
import type { AztecAddress } from "../../data/stack-types"
import { messageOf, RECIPIENT_MESSAGE } from "../../data/errors"
import { inputPrompt, isAztecPoint, parseAztecAddress } from "../../data/parse"
import { changesOf } from "../../data/pending"
import type { LabelBalance } from "../../data/ports"
import { accountName } from "../../data/wallet/types"
import { AccountTag, ActionButton, Callout, Field, LabelChip } from "../../ui"
import { ActionShell, AmountField, bound, SpendCapNote, useAction, useAmount, useFactsOf, useSpendCap } from "./shared"

interface Props {
	account: AztecAddress
	balance: LabelBalance
	onClose(): void
}

/** The connection's other accounts as one-tap recipients; nothing when it has no other. */
function OwnAccounts({ from, chosen, onPick }: { from: AztecAddress; chosen: AztecAddress | null; onPick(a: AztecAddress): void }) {
	const { connection } = useApp()
	const others = connection?.accounts.filter((a) => a !== from) ?? []
	if (!connection || others.length === 0) return null
	return (
		<fieldset className="grid min-w-0 gap-1.5">
			<legend className="text-meta text-ink-3">Or send to one of your other accounts:</legend>
			<div className="flex flex-wrap gap-1.5">
				{others.map((a) => (
					<button
						key={a}
						type="button"
						data-testid="own-recipient"
						data-address={a}
						aria-pressed={a === chosen}
						onClick={() => onPick(a)}
						className="flex min-w-0 cursor-pointer rounded-control border-2 border-transparent p-0.5 aria-pressed:border-ink focus-visible:outline-2 focus-visible:outline-ink"
					>
						<AccountTag name={accountName(connection, a)} address={a} />
					</button>
				))}
			</div>
		</fieldset>
	)
}

/** A private transfer under the same label. The page sends one transaction at a time, so a first send to a new recipient goes alone. */
export function SendDialog({ account, balance, onClose }: Props) {
	const { aztec, tx, live } = useApp()
	const [to, setTo] = useState("")
	const typed = parseAztecAddress(to)
	const recipient = typed !== null && isAztecPoint(typed) ? typed : null
	const toError = to === "" || recipient ? undefined : typed === null ? RECIPIENT_MESSAGE : messageOf("RECIPIENT_INVALID")
	const spend = useSpendCap(account, balance)
	const amount = useAmount(spend.max)
	const act = useAction(account)
	const facts = useFactsOf()
	const send = () => {
		if (!recipient || amount.amount === null) return
		const a = { to: recipient, amount: amount.amount, label: balance.label, origin: balance.origin }
		const summary = [facts.label(a.label), { key: "to", term: "To", value: a.to, mono: true }, facts.amount(a.amount)]
		const on = bound(live, account, act)
		// A send to the same account moves nothing on this page.
		const changes = a.to === account ? [] : changesOf("transferPrivate", a.amount, a)
		const r = { action: "transferPrivate", summary, amount: a.amount, changes, recipient } as const
		if (on) void act.send(r, (guard) => aztec.transferPrivate(account, a, guard(on)))
	}
	return (
		<ActionShell
			title="Send privately"
			description="Pays another Aztec account from this label. The label travels with the funds."
			action="send"
			state={act.state}
			onClose={onClose}
			done="The transfer is on Aztec. The recipient sees it under the same label."
		>
			<LabelChip label={balance.label} />
			<Field label="Recipient on Aztec" value={to} onValue={setTo} error={toError} />
			<OwnAccounts from={account} chosen={recipient} onPick={setTo} />
			<AmountField field={amount} />
			<SpendCapNote spend={spend} />
			{recipient && tx.isNewRecipient(recipient) ? (
				<Callout tone="wait" title="First send to this recipient">
					It goes alone in its own transaction. Send more once it lands.
				</Callout>
			) : null}
			<ActionButton
				variant="primary"
				disabledReason={spend.blocked ?? undefined}
				prompt={inputPrompt(to, recipient !== null, "recipient") ?? amount.prompt}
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
	const send = () => {
		if (amount.amount === null) return
		const a = { amount: amount.amount, label: balance.label, origin: balance.origin }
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
			<ActionButton variant="primary" disabledReason={spend.blocked ?? undefined} prompt={amount.prompt} onClick={send}>
				Unshield
			</ActionButton>
		</ActionShell>
	)
}

/** Moves public balance into a new private label, which waits for approval. */
export function ShieldDialog({ account, amount: available, onClose }: { account: AztecAddress; amount: bigint; onClose(): void }) {
	const { aztec, live } = useApp()
	const amount = useAmount(available)
	const act = useAction(account)
	const facts = useFactsOf()
	const send = () => {
		const value = amount.amount
		if (value === null) return
		const summary = [facts.amount(value), { key: "into", term: "Into", value: "A new private label" }]
		const on = bound(live, account, act)
		const r = { action: "shield", summary, amount: value, changes: changesOf("shield", value) } as const
		if (on) void act.send(r, (guard) => aztec.shield(account, value, guard(on)))
	}
	return (
		<ActionShell
			title="Shield"
			description="Moves public balance into a new private label. The label cannot be sent or unshielded until the allow list approves it; leaving to Ethereum never waits for the list."
			action="shield"
			state={act.state}
			onClose={onClose}
			done="Shielded. The new label reads Not enabled yet until the allow list includes it, then Enabled."
		>
			<AmountField field={amount} />
			<ActionButton variant="primary" prompt={amount.prompt} onClick={send}>
				Shield
			</ActionButton>
		</ActionShell>
	)
}
