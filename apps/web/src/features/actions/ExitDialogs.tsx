import { useState } from "react"
import type { Address } from "viem"
import { useApp, usePageMessage } from "../../app/context"
import { useLabelNotes } from "../../app/queries"
import type { AztecAddress } from "../../data/stack-types"
import { collectsAfterFinality, exitNeedsSpendWallet } from "../../data/capabilities"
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
	HeldElsewhereWarning,
	LabelWithdrawWarning,
	OwnerWarning,
	PayeeField,
	PublicWithdrawWarning,
	EXIT_WINDOW_LINE,
	SPEND_WINDOW_MIN,
	SpendCapNote,
	useAction,
	useAmount,
	useFactsOf,
	useHeldIntent,
	usePayee,
	useSendClosed,
	useSpendCap,
} from "./shared"

/** The ragequit's alone: unlike a private exit, its `RagequitTicket` names the label on Aztec as soon as it lands. */
const RAGEQUIT_PUBLIC =
	"Its label, payee and amount are public on Aztec as soon as it lands, and on Ethereum again when it is collected. Anyone who held a note of this label before, and whoever runs the allow list, can recognise the label. Several ragequits of one label can be seen to belong together."
const COLLECT = "The exit is on Aztec. Collect it on Ethereum from Exits once its epoch is proven."
const COLLECT_FINAL =
	"The exit is on Aztec. Collect it on Ethereum from Exits once its epoch is proven and Ethereum has finalized that proof."
/** The two accounts every exit's review warns off paying its collect from: the page knows neither one's bridges. */
export const PAYER_RULE =
	"not your pool owner's, and not one that sent a bridge in. Collecting from either links it to this payee in public."
const COLLECT_PAYER = `Collecting it on Ethereum later takes a funded Ethereum account to pay the gas: ${PAYER_RULE}`
const BALANCE_PUBLIC = "Public: your Aztec account, the payee and the amount."
export const PRIVATE_PUBLIC =
	"Public: the payee and the amount. This transaction does not name your Aztec account, but the amount and the timing can still link it to you."

/** What a sent exit says next on build `d`: where the enclave signer's policy co-signs collects, the wait for L1 finality too. */
export const exitDone = (d: Parameters<typeof collectsAfterFinality>[0]): string => (collectsAfterFinality(d) ? COLLECT_FINAL : COLLECT)

/**
 * How long after its approval in the wallet a withdrawal's ticket may take to show on Exits: its window, which starts
 * at the wallet's anchor, before the approval that sends it, plus a margin for the listing's read. The Confirm is no
 * bound, since the wallet's consent to the seal can come any time after it; that consent precedes the anchor only by the
 * wallet's simulation, which the margin also covers.
 */
const REPEAT_WAIT_MIN = SPEND_WINDOW_MIN + 5

/**
 * A second withdrawal while the first may still land pays the payee again when it spends other notes, and the page keeps
 * no record of either past a reload. Exits lists a ticket only once its transaction is in a block, so it can show none
 * for an exit still on its way; past its window that exit can no longer land.
 */
export const REPEAT_EXIT_LINE = `If an earlier withdrawal may still be on its way, wait until ${REPEAT_WAIT_MIN} minutes after you approved it in your Aztec wallet, then look up its payee on Exits: with no ticket there by then, it can no longer land. A second withdrawal from other notes before that can pay the payee twice.`

/**
 * What a withdrawal the wallet seals says before its Confirm: its window, the repeat line, and when its ticket, or each
 * of `tickets`, can be collected, the enclave's policy co-signing only once Ethereum has finalized the proof. Nothing
 * on a build where the wallet does not seal it.
 */
export function SealedExitNotes({ tickets = 1 }: { tickets?: number }) {
	const { source } = useApp()
	if (!exitNeedsSpendWallet(source.deployment)) return null
	const collect = tickets === 1 ? "collect its ticket" : "collect each ticket"
	return (
		<div className="grid gap-1 text-xs text-ink-3" data-testid="exit-sealed-notes">
			<p>{EXIT_WINDOW_LINE}</p>
			<p>{REPEAT_EXIT_LINE}</p>
			<p>{`Once it is on Aztec, ${collect} on Ethereum from Exits after its epoch is proven and Ethereum has finalized that proof.`}</p>
		</div>
	)
}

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
	/** Whether the exit goes out through the wallet's seal, which says its window and repeats first. */
	sealed?: boolean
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
function ExitReview({ payee, amount, label, labelPublic, exposes, confirm, closed, sealed, onBack, onConfirm }: ReviewProps) {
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
			{sealed ? <SealedExitNotes /> : null}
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
export function listedAt<H extends AztecSendHooks>(guard: Guard, on: H, list: () => void): H {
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
	const attempt = useHeldIntent(source.ragequitSeed, `${pick}|${payee.text}`)
	// A pick a refetch took out of the choices is no pick, so Review never shows a sum the notes no longer make.
	const amount = pick !== null && choices.some((c) => c.key === pick) ? BigInt(pick) : null
	const confirm = async (r: Reviewed) => {
		const { payee: to, amount: value } = r
		// Taken before anything awaits, so a drop of the intent during the note read below ends this attempt too.
		const current = attempt()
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
				listedAt(guard, { ...on, live: current }, () => addPayee(to)),
			)
		})
	}
	return (
		<ActionShell
			title="Leave to Ethereum (ragequit)"
			description="Leaves whole notes of this label to Ethereum, in public."
			action="ragequit"
			state={act.state}
			onClose={onClose}
			done={exitDone(source.deployment)}
		>
			<Callout tone="attn" title="This exit is public">
				{RAGEQUIT_PUBLIC}
			</Callout>
			<SignerStop />
			<PublicWithdrawWarning account={account} />
			<LabelWithdrawWarning />
			<HeldElsewhereWarning account={account} />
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
			<HeldElsewhereWarning account={account} />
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
	const attempt = useHeldIntent(source.exitSeed, `${amount.text}|${payee.text}`)
	const confirm = async (r: Reviewed) => {
		// Taken before anything awaits, as the ragequit's.
		const current = attempt()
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
				listedAt(guard, { ...on, live: current }, () => addPayee(r.payee)),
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
			<SignerStop />
			<PublicWithdrawWarning account={account} />
			<HeldElsewhereWarning account={account} />
			{review ? (
				<ExitReview
					payee={review.payee}
					amount={review.amount}
					label={balance.label}
					labelPublic={false}
					exposes={PRIVATE_PUBLIC}
					confirm="Withdraw to Ethereum"
					closed={closed}
					sealed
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
