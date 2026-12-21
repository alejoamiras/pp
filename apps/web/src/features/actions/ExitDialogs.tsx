import { useEffect, useState } from "react"
import type { Address } from "viem"
import { useApp, usePageMessage } from "../../app/context"
import { useLabelNotes } from "../../app/queries"
import type { AztecAddress } from "../../data/stack-types"
import { collectsAfterFinality } from "../../data/capabilities"
import { ragequitChunks, singleCallAmounts } from "../../data/chunks"
import { BridgeFailure, codeOf } from "../../data/errors"
import { changesOf } from "../../data/pending"
import type { AztecSendHooks, LabelBalance } from "../../data/ports"
import { ActionButton, Callout, Choices, type Fact, Facts, LabelChip, plainAmount } from "../../ui"
import { SignerStop } from "../bridge/SignerStop"
import {
	ActionShell,
	AmountField,
	bound,
	type Guard,
	LabelWithdrawWarning,
	OwnerWarning,
	PayeeField,
	PublicWithdrawWarning,
	SpendCapNote,
	useAction,
	useAmount,
	useFactsOf,
	usePayee,
	useSendClosed,
	useSpendCap,
} from "./shared"

const PUBLIC_LABEL = "Leaving to Ethereum is public: it shows this label on Ethereum, next to the payee."
const COLLECT = "The exit is on Aztec. Collect it on Ethereum from Exits once its epoch is proven."
const COLLECT_FINAL =
	"The exit is on Aztec. Collect it on Ethereum from Exits once its epoch is proven and Ethereum has finalized that proof."
const COLLECT_PAYER =
	"Collecting it on Ethereum later takes a funded Ethereum account to pay the gas. Not your pool owner's: collecting from it links the owner to this payee in public."
const BALANCE_PUBLIC = "Public: your Aztec account, the payee and the amount."
export const PRIVATE_PUBLIC =
	"Public: the payee and the amount. This transaction does not name your Aztec account, but the amount and the timing can still link it to you."

/** What a sent exit says next on build `d`: where the enclave signer's policy co-signs collects, the wait for L1 finality too. */
export const exitDone = (d: Parameters<typeof collectsAfterFinality>[0]): string => (collectsAfterFinality(d) ? COLLECT_FINAL : COLLECT)

interface ReviewProps {
	payee: Address
	amount: bigint
	/** The label the amount leaves from, `null` for the public balance. */
	label: bigint | null
	/** Whether the exit shows the label on Ethereum, which tags the confirm public. */
	labelPublic: boolean
	/** What the exit makes public, when the dialog does not already say it. */
	exposes?: string
	confirm: string
	/** Why the confirm is closed now, as `useSendClosed` says. */
	closed: string | undefined
	onBack(): void
	onConfirm(): void
}

/** What an exit carries: no label fact for the public balance, which has none. */
function useExitFacts() {
	const facts = useFactsOf()
	return ({ payee, amount }: Reviewed, label: bigint | null): Fact[] => [
		{ key: "payee", term: "Payee on Ethereum", value: payee, mono: true },
		facts.amount(amount),
		...(label === null ? [] : [facts.label(label)]),
	]
}

/** The confirm step. While the send is out the shell shows its facts in place of this step. */
function ExitReview({ payee, amount, label, labelPublic, exposes, confirm, closed, onBack, onConfirm }: ReviewProps) {
	const exitFacts = useExitFacts()
	return (
		<div className="grid gap-3" data-testid="exit-review">
			<Facts facts={exitFacts({ payee, amount }, label)} />
			{exposes ? (
				<p className="text-sm text-ink-2" data-testid="exit-public">
					{exposes}
				</p>
			) : null}
			<OwnerWarning payee={payee} />
			<p className="text-xs text-ink-3" data-testid="exit-collect-payer">
				{COLLECT_PAYER}
			</p>
			<div className="flex flex-wrap gap-2">
				<ActionButton onClick={onBack}>Back</ActionButton>
				<ActionButton variant="primary" tag={labelPublic ? "public" : undefined} disabledReason={closed} onClick={onConfirm}>
					{confirm}
				</ActionButton>
			</div>
		</div>
	)
}

/** What a review shows and its confirm sends, fixed at Review: a refetch of the cap under it changes neither. */
interface Reviewed {
	payee: Address
	amount: bigint
}

const reviewed = (payee: Address | null, amount: bigint | null): Reviewed | null => (payee && amount !== null ? { payee, amount } : null)

/** `on` behind the attempt's guard, with the payee joining Exits at the handoff: an exit whose outcome is never read must still be listed. */
export function listedAt(guard: Guard, on: AztecSendHooks, list: () => void): AztecSendHooks {
	const g = guard(on)
	return {
		...g,
		handoff() {
			g.handoff()
			list()
		},
	}
}

/** The sums of the label's 1 to 8 largest notes, as choices. */
function useChunkChoices(account: AztecAddress, label: bigint) {
	const { source, aztec } = useApp()
	const { decimals, symbol } = source.deployment
	const notes = useLabelNotes(aztec, account, label)
	const choices = singleCallAmounts(notes.data ?? []).map((v, i) => ({
		key: v.toString(),
		label: `${plainAmount(v, decimals)} ${symbol}`,
		note: i === 0 ? "Your largest note" : `Your ${i + 1} largest notes`,
	}))
	return { notes, choices }
}

interface LabelProps {
	account: AztecAddress
	balance: LabelBalance
	onClose(): void
}

/**
 * Exact chunks only, so nothing is left as change. The confirmed amount is re-derived against the
 * notes as they are right before sending, so a note set that changed under the dialog sends nothing,
 * and the send stays bound to the Aztec connection the confirm was made in.
 */
export function RagequitDialog({ account, balance, onClose }: LabelProps) {
	const { source, aztec, live, addPayee } = useApp()
	const say = usePageMessage()
	const { notes, choices } = useChunkChoices(account, balance.label)
	const payee = usePayee()
	const [pick, setPick] = useState<string | null>(null)
	const [review, setReview] = useState<Reviewed | null>(null)
	const act = useAction(account)
	const exitFacts = useExitFacts()
	const closed = useSendClosed(account)("ragequit")
	const { ragequitSeed } = source
	// biome-ignore lint/correctness/useExhaustiveDependencies: a kept seed belongs to the form it was drawn for.
	useEffect(() => {
		ragequitSeed?.forget()
	}, [ragequitSeed, pick, payee.text])
	// A pick a refetch took out of the choices is no pick, so Review never shows a sum the notes no longer make.
	const amount = pick !== null && choices.some((c) => c.key === pick) ? BigInt(pick) : null
	const confirm = async (r: Reviewed) => {
		const { payee: to, amount: value } = r
		// Taken before anything awaits, so a drop of the intent during the note read below ends this attempt too.
		const current = ragequitSeed?.attempt() ?? (() => true)
		const on = bound(live, account, act)
		if (!on) return
		// The note read runs under the send lock, so a second click or a Cancel meanwhile sends nothing more.
		const at = { label: balance.label }
		const request = {
			action: "ragequit",
			summary: exitFacts(r, at.label),
			amount: value,
			changes: changesOf("ragequit", value, at),
		} as const
		await act.send(request, async (guard) => {
			if (ragequitChunks(await aztec.notesByLabel(account, balance.label), value).length !== 1)
				throw new BridgeFailure("NO_EXACT_CHUNKS")
			return aztec.ragequit(
				account,
				{ payee: to, label: balance.label, amount: value },
				{ ...listedAt(guard, on, () => addPayee(to)), live: current },
			)
		})
	}
	return (
		<ActionShell
			title="Leave to Ethereum (ragequit)"
			description={PUBLIC_LABEL}
			action="ragequit"
			state={act.state}
			onClose={onClose}
			done={exitDone(source.deployment)}
		>
			<Callout tone="attn" title="This exit is public">
				{PUBLIC_LABEL}
			</Callout>
			<SignerStop />
			<PublicWithdrawWarning account={account} />
			<LabelWithdrawWarning />
			{review ? (
				<ExitReview
					payee={review.payee}
					amount={review.amount}
					label={balance.label}
					labelPublic
					confirm="Leave to Ethereum"
					closed={closed}
					onBack={() => {
						act.stop()
						setReview(null)
					}}
					onConfirm={() => void confirm(review)}
				/>
			) : (
				<>
					{notes.isError ? (
						<Callout tone="bad" title="We could not read this label's notes">
							{say(codeOf(notes.error) ?? "RPC_FAILED")}
						</Callout>
					) : null}
					<Choices
						legend="Amount: whole notes only, so nothing is left as change"
						choices={choices}
						selected={pick}
						onSelect={setPick}
					/>
					<PayeeField field={payee} />
					<ActionButton
						variant="primary"
						disabledReason={closed}
						prompt={amount === null ? "Pick an amount" : payee.prompt}
						onClick={() => setReview(reviewed(payee.payee, amount))}
					>
						Review
					</ActionButton>
				</>
			)}
		</ActionShell>
	)
}

/** Leaves the public balance to Ethereum; no label is shown there. The send stays bound to the Aztec connection the confirm was made in. */
export function WithdrawDialog({ account, amount: available, onClose }: { account: AztecAddress; amount: bigint; onClose(): void }) {
	const { source, aztec, live, addPayee } = useApp()
	const amount = useAmount(available)
	const payee = usePayee()
	const [review, setReview] = useState<Reviewed | null>(null)
	const act = useAction(account)
	const exitFacts = useExitFacts()
	const closed = useSendClosed(account)("exitPublic")
	const confirm = async (a: Reviewed) => {
		const on = bound(live, account, act)
		if (!on) return
		const request = {
			action: "exitPublic",
			summary: exitFacts(a, null),
			amount: a.amount,
			changes: changesOf("exitPublic", a.amount),
		} as const
		await act.send(request, (guard) =>
			aztec.exitPublic(
				account,
				a,
				listedAt(guard, on, () => addPayee(a.payee)),
			),
		)
	}
	return (
		<ActionShell
			title="Withdraw to Ethereum"
			description="Leaves your public balance to Ethereum. It carries no label, so none is shown there."
			action="withdraw"
			state={act.state}
			onClose={onClose}
			done={exitDone(source.deployment)}
		>
			{review ? (
				<ExitReview
					payee={review.payee}
					amount={review.amount}
					label={null}
					labelPublic={false}
					exposes={BALANCE_PUBLIC}
					confirm="Withdraw to Ethereum"
					closed={closed}
					onBack={() => {
						act.stop()
						setReview(null)
					}}
					onConfirm={() => void confirm(review)}
				/>
			) : (
				<>
					<AmountField field={amount} />
					<PayeeField field={payee} />
					<ActionButton
						variant="primary"
						disabledReason={closed}
						prompt={amount.prompt ?? payee.prompt}
						onClick={() => setReview(reviewed(payee.payee, amount.amount))}
					>
						Review
					</ActionButton>
				</>
			)}
		</ActionShell>
	)
}

export function LabelExitDialog({ account, balance, onClose }: LabelProps) {
	const { source, aztec, live, addPayee } = useApp()
	const spend = useSpendCap(account, balance)
	const amount = useAmount(spend.max)
	const payee = usePayee()
	const [review, setReview] = useState<Reviewed | null>(null)
	const act = useAction(account)
	const exitFacts = useExitFacts()
	const closed = useSendClosed(account)("exitPrivate")
	const confirm = async (r: Reviewed) => {
		const a = { payee: r.payee, amount: r.amount, label: balance.label }
		const on = bound(live, account, act)
		if (!on) return
		const request = {
			action: "exitPrivate",
			summary: exitFacts(r, a.label),
			amount: a.amount,
			changes: changesOf("exitPrivate", a.amount, a),
		} as const
		await act.send(request, (guard) =>
			aztec.exitPrivate(
				account,
				a,
				listedAt(guard, on, () => addPayee(r.payee)),
			),
		)
	}
	return (
		<ActionShell
			title="Withdraw to Ethereum"
			description="Withdraws part of this label's balance to Ethereum without naming your Aztec account."
			action="exit"
			state={act.state}
			onClose={onClose}
			done={exitDone(source.deployment)}
		>
			<PublicWithdrawWarning account={account} />
			{review ? (
				<ExitReview
					payee={review.payee}
					amount={review.amount}
					label={balance.label}
					labelPublic={false}
					exposes={PRIVATE_PUBLIC}
					confirm="Withdraw to Ethereum"
					closed={closed}
					onBack={() => {
						act.stop()
						setReview(null)
					}}
					onConfirm={() => void confirm(review)}
				/>
			) : (
				<>
					<LabelChip label={balance.label} />
					<AmountField field={amount} />
					<SpendCapNote spend={spend} />
					<PayeeField field={payee} />
					<ActionButton
						variant="primary"
						disabledReason={closed ?? spend.blocked ?? undefined}
						prompt={amount.prompt ?? payee.prompt}
						onClick={() => setReview(reviewed(payee.payee, amount.amount))}
					>
						Review
					</ActionButton>
				</>
			)}
		</ActionShell>
	)
}
