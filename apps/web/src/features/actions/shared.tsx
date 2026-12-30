import { SPEND_WINDOW } from "@pp/label-paths"
import { type ReactNode, useEffect, useRef, useState } from "react"
import { type Address, type Hex, isAddressEqual } from "viem"
import { type App, useApp, usePageMessage, useSignerVerdict } from "../../app/context"
import { useLive } from "../../app/live"
import { type NoteSet, useLabelNotes } from "../../app/queries"
import { spendCap } from "../../data/chunks"
import {
	type AspRecordFacts,
	BridgeFailure,
	codeOf,
	failureMessageOf,
	listed,
	messageOf,
	PAYEE_MESSAGES,
	pageMessageOf,
	RECIPIENT_MESSAGE,
	revertCopy,
	type UiCode,
} from "../../data/errors"
import { accountName, type AztecConnection } from "../../data/wallet/types"
import { inputPrompt, isAztecPoint, parseAmount, parseAztecAddress, parsePayee } from "../../data/parse"
import { bindAztecSend } from "../../data/sends"
import type { AztecSendHooks, Deployment, LabelBalance, Sent } from "../../data/ports"
import type { SeedHold } from "../../data/source"
import { type AztecAction, offersExits, pageOffers, sendNeedsSpendWallet } from "../../data/capabilities"
import type { AztecAddress } from "../../data/stack-types"
import { type Change, LIST_WAIT_COPY, STAGE_COPY, type Stage } from "../../data/pending"
import { type TxAction, type TxOutcome, UNCONFIRMED } from "../../data/tx"
import type { SendHooks } from "../../app/useTx"
import { AccountTag, ActionButton, Callout, type Fact, Facts, Field, LabelChip, Modal, plainAmount, shortHex } from "../../ui"
import { THROUGH_SIGNER } from "../balances/reasons"
import { signerReason } from "../bridge/SignerStop"
import { useDialogLife } from "./useDialogLife"

/**
 * Past `preparing` the wallet holds the request, so closing the dialog no longer stops the send.
 * `summary`: what the send carries, fixed at the click, so a refetch under the dialog cannot change it.
 * `landed`: the attempt that landed, which can be an earlier one than the form now shows when the page
 * lands it later.
 */
export type ActionState =
	| { kind: "idle" }
	| { kind: "sending"; stage: Stage; summary: readonly Fact[]; waiting?: true }
	| { kind: "failed"; code: UiCode; reason?: string; txHash?: Hex; facts?: AspRecordFacts }
	| { kind: "done"; read: boolean; landed: Landed }

/** Wraps a send's hooks so its handoff refuses once the attempt was stopped. */
export type Guard = <H extends AztecSendHooks>(on: H) => H

/** One send as the dialog asks for it: what it shows while out, and what it moves. */
export interface SendRequest {
	action: TxAction
	summary: readonly Fact[]
	amount: bigint
	changes: readonly Change[]
	recipient?: AztecAddress
}

/** A send that landed, as its dialog asked for it, with its transaction when the wallet named one. */
export interface Landed {
	request: SendRequest
	txHash?: Hex
}

const handedOff = (s: ActionState) => s.kind === "sending" && s.stage !== "preparing"

/**
 * `on` for one attempt of `run`: once `current()` is false its handoff refuses, and so does an intent's `live`, which a
 * sealed spend checks before the wallet's seal and the enclave's signing; so a stop or a close asks nothing more of the
 * wallet or the signer. The handoff also refuses with the page's reason once `hooks` refuses the send. `held` runs the
 * moment the wallet has it, before any render can show that. `wait` carries the attempt's stop and its wait for the
 * page's next allow-list load.
 */
export function guarded<H extends AztecSendHooks>(
	on: H,
	current: () => boolean,
	hooks: SendHooks,
	held?: () => void,
	wait?: Pick<AztecSendHooks, "signal" | "waiting">,
): H {
	const intent = "live" in on && typeof on.live === "function" ? (on.live as () => boolean) : undefined
	return {
		...on,
		...(wait?.signal ? { signal: wait.signal } : {}),
		...(wait?.waiting ? { waiting: wait.waiting } : {}),
		...(intent ? { live: () => current() && intent() } : {}),
		handoff() {
			if (!current()) throw new BridgeFailure("CONTEXT_CHANGED")
			const refused = hooks.refused()
			if (refused !== null) throw new BridgeFailure(refused)
			on.handoff()
			held?.()
			hooks.handedOff()
		},
		sent() {
			on.sent?.()
			hooks.sent()
		},
	}
}

/**
 * Runs one send through the page's send lock and keeps its outcome for the dialog. The lock is taken
 * at the click, before any read the send makes; Back, `stop` or closing the dialog stops the attempt,
 * and a stopped attempt's handoff refuses, so nothing reaches the wallet after it.
 */
export function useAction(from: AztecAddress) {
	const { tx } = useApp()
	const [state, setState] = useState<ActionState>({ kind: "idle" })
	const { mounted, attempt, stopper, unwatch } = useDialogLife()
	// The last attempt that failed with a transaction the page may still land, on a Refresh or after its revert:
	// kept through a refused retry and a stop, so that landing still ends this dialog as sent, with what it sent.
	const unsettled = useRef<(Landed & { txHash: Hex }) | null>(null)
	const setFor = (n: number, s: ActionState) => {
		if (mounted.current && attempt.current === n) setState(s)
	}
	const u = unsettled.current
	const later = state.kind !== "sending" && u ? tx.landedLater.get(u.txHash) : undefined
	return {
		state: u === null || later === undefined ? state : ({ kind: "done", read: later, landed: u } as const),
		async send(r: SendRequest, call: (guard: Guard) => Promise<Sent>): Promise<boolean> {
			const { action, summary, amount, changes, recipient } = r
			const n = ++attempt.current
			stopper.current = new AbortController()
			const { signal } = stopper.current
			setState({ kind: "sending", stage: "preparing", summary })
			const onStage = (stage: Stage) => setFor(n, { kind: "sending", stage, summary })
			let txHash: Hex | undefined
			const waiting = (listLoad: boolean) =>
				setFor(n, { kind: "sending", stage: "preparing", summary, ...(listLoad ? { waiting: true as const } : {}) })
			const handed = async (hooks: SendHooks) => {
				const sent = await call((on) => guarded(on, () => attempt.current === n, hooks, undefined, { signal, waiting }))
				txHash = sent.txHash
				return sent
			}
			const outcome = await tx.run(action, from, handed, {
				amount,
				changes,
				onStage,
				signal,
				...(recipient ? { recipient } : {}),
			})
			// A hash the page already landed is no later landing of this attempt.
			if (!outcome.ok && outcome.txHash && mounted.current && tx.landedNow(outcome.txHash) === undefined) {
				unsettled.current = { request: r, txHash: outcome.txHash }
				unwatch.current?.()
				unwatch.current = tx.watchLanding(outcome.txHash)
			}
			const landed: Landed = { request: r, ...(txHash ? { txHash } : {}) }
			setFor(
				n,
				outcome.ok ? { kind: "done", read: outcome.read, landed } : { kind: "failed", code: outcome.code, ...detailOf(outcome) },
			)
			return outcome.ok && attempt.current === n
		},
		fail: (code: UiCode) => setState({ kind: "failed", code }),
		/** Stops the attempt in progress unless the wallet already holds it, and clears its outcome. */
		stop() {
			if (handedOff(state)) return
			attempt.current++
			stopper.current?.abort()
			setState({ kind: "idle" })
		},
	}
}

/**
 * Why a dialog's send from `account` is closed now, as the panel's own buttons say it: for an action the enclave signer
 * co-signs, the page's verdict on it; its grant, a send in flight, one from `account` that may still land, or the
 * finality wait. `undefined` when it is open.
 */
export function useSendClosed(account: AztecAddress) {
	const { refusal, tx, source } = useApp()
	const page = pageOffers(source.deployment)
	const signer = signerReason(useSignerVerdict().verdict)
	return (action: AztecAction & TxAction): string | undefined => {
		if (THROUGH_SIGNER.has(action) && signer !== undefined) return signer
		const code = refusal(action) ?? tx.blocked(action, account)
		return code === null ? undefined : pageMessageOf(code, page)
	}
}

export const detailOf = (o: Extract<TxOutcome, { ok: false }>) => ({
	...(o.reason ? { reason: o.reason } : {}),
	...(o.txHash ? { txHash: o.txHash } : {}),
	...(o.facts ? { facts: o.facts } : {}),
})

/** A typed amount in base units, checked against `0 < amount ≤ max`; the error shows once something is typed, `prompt` until it is valid. */
export function useAmount(max: bigint) {
	const { source } = useApp()
	const { decimals, symbol } = source.deployment
	const [text, setText] = useState("")
	const parsed = parseAmount(text, decimals)
	const amount = parsed !== null && parsed > 0n && parsed <= max ? parsed : null
	const error =
		text !== "" && amount === null ? `Enter an amount above zero and at most ${plainAmount(max, decimals)} ${symbol}.` : undefined
	return { text, setText, amount, error, max, prompt: inputPrompt(text, amount !== null, "amount") }
}

/** Summary facts in every decimal an amount has, since what is sent is irreversible. */
export function useFactsOf() {
	const { source } = useApp()
	const { decimals, symbol } = source.deployment
	return {
		amount: (amount: bigint): Fact => ({ key: "amount", term: "Amount", value: `${plainAmount(amount, decimals)} ${symbol}` }),
		label: (label: bigint): Fact => ({ key: "label", term: "Label", value: <LabelChip label={label} /> }),
	}
}

/**
 * A sealed send's hold on the form it is confirmed from: drops `seed`'s kept output seed whenever `form` changes, and
 * gives each Confirm its `IntentHooks.live`, to be taken before anything awaits. Where no seed is kept, always live.
 */
export function useHeldIntent(seed: SeedHold | undefined, form: string): () => () => boolean {
	// biome-ignore lint/correctness/useExhaustiveDependencies: a kept seed belongs to the form it was drawn for.
	useEffect(() => {
		seed?.forget()
	}, [seed, form])
	return () => seed?.attempt() ?? (() => true)
}

/** The send bound to the connection that lists `account` at the click, or `null` with the dialog failed. */
export function bound(live: App["live"], account: AztecAddress, act: { fail(code: UiCode): void }): AztecSendHooks | null {
	try {
		return bindAztecSend(live.get, account)
	} catch (err) {
		act.fail(codeOf(err) ?? "CONTEXT_CHANGED")
		return null
	}
}

/**
 * The most one spend of `balance`'s label can move (`spendCap`), from the label's notes in `set`: `max` for the
 * form, never above the balance, which is read apart and can lag the notes; `cap` is null until they
 * are read, and `blocked` says why the spend waits meanwhile. The port checks again before the handoff.
 */
export function useSpendCap(account: AztecAddress, balance: LabelBalance, set: NoteSet = "private") {
	const { aztec } = useApp()
	const notes = useLabelNotes(aztec, account, balance.label, set)
	const cap = notes.data ? spendCap(notes.data) : null
	const short = cap !== null && cap < balance.balance
	const blocked = notes.isError ? "We could not read this label's notes." : cap === null ? "Reading this label's notes…" : null
	return { cap, max: short && cap !== null ? cap : balance.balance, notes, blocked, short }
}

/** Says why a spend's amount stops short of the label's balance, or that its notes could not be read. */
export function SpendCapNote({ spend }: { spend: ReturnType<typeof useSpendCap> }) {
	const { source } = useApp()
	const say = usePageMessage()
	const { decimals, symbol } = source.deployment
	if (spend.notes.isError)
		return (
			<Callout tone="bad" title="We could not read this label's notes">
				{say(codeOf(spend.notes.error) ?? "RPC_FAILED")}
			</Callout>
		)
	if (!spend.short || spend.cap === null) return null
	return (
		<p className="text-xs text-ink-3">
			One transaction spends at most this label's 8 largest notes: up to {plainAmount(spend.cap, decimals)} {symbol}. Move the rest in
			another transaction.
		</p>
	)
}

export function AmountField({ field, label = "Amount" }: { field: ReturnType<typeof useAmount>; label?: string }) {
	const { source } = useApp()
	const { decimals, symbol } = source.deployment
	return (
		<Field
			label={`${label} (${symbol})`}
			inputMode="decimal"
			value={field.text}
			onValue={field.setText}
			error={field.error}
			hint={`Up to ${plainAmount(field.max, decimals)} ${symbol}.`}
			aside={<ActionButton onClick={() => field.setText(plainAmount(field.max, decimals))}>All</ActionButton>}
		/>
	)
}

/** The connection's other accounts as one-tap recipients; nothing when it has no other. */
export function OwnAccounts({
	from,
	chosen,
	onPick,
	legend = "Or send to one of your other accounts:",
}: {
	from: AztecAddress
	chosen: AztecAddress | null
	onPick(a: AztecAddress): void
	legend?: string
}) {
	const { connection } = useApp()
	const others = connection?.accounts.filter((a) => a !== from) ?? []
	if (!connection || others.length === 0) return null
	return (
		<fieldset className="grid min-w-0 gap-1.5">
			<legend className="text-meta text-ink-3">{legend}</legend>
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

/** A recipient typed or picked, checked on the curve: an address off it can receive no notes. */
export function useRecipient(initial = "") {
	const [to, setTo] = useState(initial)
	const typed = parseAztecAddress(to)
	const recipient = typed !== null && isAztecPoint(typed) ? typed : null
	const error = to === "" || recipient ? undefined : typed === null ? RECIPIENT_MESSAGE : messageOf("RECIPIENT_INVALID")
	return { to, setTo, recipient, error, prompt: inputPrompt(to, recipient !== null, "recipient") }
}

/**
 * A payee typed by the user: strict checksum, not zero, not the portal. It starts empty: the selected account is often
 * the one that bridged in, and a default would tie the exit to it.
 */
export function usePayee() {
	const { source } = useApp()
	const [text, setText] = useState("")
	const parsed = parsePayee(text, source.deployment.portal)
	return {
		text,
		setText,
		payee: parsed.ok ? parsed.payee : null,
		error: text !== "" && !parsed.ok ? PAYEE_MESSAGES[parsed.reason] : undefined,
		prompt: inputPrompt(text, parsed.ok, "payee"),
	}
}

export const PAYEE_HINT =
	"The Ethereum address that receives the funds when the exit is collected. An address you used before, such as the one you bridged from, ties this exit to what it did on Ethereum."

export function PayeeField({ field }: { field: ReturnType<typeof usePayee> }) {
	return <Field label="Payee on Ethereum" value={field.text} onValue={field.setText} error={field.error} hint={PAYEE_HINT} />
}

/** Warns, never refuses: paying the pool owner ties the exit to that account on Ethereum. */
export function OwnerWarning({ payee }: { payee: Address }) {
	const { live } = useApp()
	const { owner } = useLive(live)
	if (!owner || !isAddressEqual(owner, payee)) return null
	return (
		<Callout tone="attn" title="This payee is your pool owner's address">
			The exit will be linked to that account on Ethereum. Use another address you control to keep them apart.
		</Callout>
	)
}

/** Warns, never refuses: a public withdrawal from `account` that reverted can still land, to the payee it named. */
export function PublicWithdrawWarning({ account }: { account: AztecAddress }) {
	const { tx } = useApp()
	if (tx.reverting("exitPublic", account) !== "WAIT_PUBLIC_WITHDRAW") return null
	return (
		<Callout tone="attn" title="Your last withdrawal from your public balance may still land">
			It read as reverted, but another block can carry it until its block is finalized. Withdrawing to the same address from a label
			now could pay it twice.
		</Callout>
	)
}

/**
 * Warns, never refuses: a send from another account on this page may still land, and switching accounts does not show
 * it failed. Shown in every dialog that pays someone, before its confirm.
 */
export function HeldElsewhereWarning({ account }: { account: AztecAddress }) {
	const { tx, connection } = useApp()
	const others = tx.heldElsewhere(account)
	if (others.length === 0) return null
	return (
		<Callout tone="attn" title="A send from another account may still land">
			The page does not know yet how {others.length === 1 ? "the last send" : "the last sends"} from {heldNames(connection, others)}{" "}
			ended. Switching accounts does not show that it failed: a payment from this account could go out beside it. Check your balances
			or your wallet's activity first.
		</Callout>
	)
}

/** Names only the accounts `connection` still shares, as a disconnect or Forget leaves others it no longer lists. */
export const heldNames = (connection: Pick<AztecConnection, "accounts" | "aliases"> | null, held: readonly AztecAddress[]): string => {
	const named = connection === null ? [] : held.filter((a) => connection.accounts.includes(a)).map((a) => accountName(connection, a))
	const unnamed = held.length - named.length
	return listed(unnamed === 0 ? named : [...named, unnamed === 1 ? "another account" : `${unnamed} other accounts`])
}

/** Warns, never refuses: a withdrawal from a label that reverted on this page, from any account, can still land. */
export function LabelWithdrawWarning() {
	const { tx } = useApp()
	// No account, so only the page-wide hold that a private exit's revert puts on a public exit answers.
	if (tx.reverting("exitPublic", null) !== "WAIT_LABEL_WITHDRAW") return null
	return (
		<Callout tone="attn" title="A withdrawal from a label may still land">
			It read as reverted, but another block can carry it until its block is finalized or its deadline has passed. Leaving to the same
			address now could pay it twice.
		</Callout>
	)
}

/** The page's sentence for a listed revert reason; an unlisted one shows nothing. */
export function RevertLine({ reason }: { reason: string | undefined }) {
	const copy = revertCopy(reason)
	return copy === null ? null : <p className="mt-1">{copy}</p>
}

interface ShellProps {
	title: string
	description: string
	action: string
	state: ActionState
	onClose(): void
	/** What happened, in the page's words, after a success; from what the landed attempt sent when that matters. */
	done: string | ((landed: Landed) => string)
	/** After a success whose balances were not read in time; a send that moves no balance says `done` again. */
	unread?: string
	/** Below the success, for what the landed send leads to. */
	after?: (landed: Landed) => ReactNode
	children: ReactNode
}

/** A landed send whose balances the page could not read in time: say only what is known. */
export const UNREAD = "It is in an Aztec block. Your balances here update once your wallet's read catches up; Refresh reads them again."

/** A first send makes a handshake per label paid, each announced under a tag from the recipient's address alone. */
export const FIRST_SEND = "A first send to someone new is visible to anyone who knows their address."

/**
 * A transaction's effects grow with each label it pays, and each label pushes one delivery nullifier beside the notes
 * its S1 lists in clear: on a repeat send the nullifiers less that list, less the protocol's one, count its labels
 * exactly.
 */
export const COUNT_SEEN = "A transaction can reveal exactly how many labels it uses; the recipient sees which."

/** Parts paid in one transaction share its hash, so the recipient learns that its labels came from one sender. */
export const LINKED_LABELS = "Combining labels links these payments in one transaction."

/** `SPEND_WINDOW` in whole minutes. */
export const SPEND_WINDOW_MIN = Number(SPEND_WINDOW / 60n)

/**
 * The token sets a screened S1's expiry to its anchor's time plus `SPEND_WINDOW`, the anchor being the block the wallet
 * builds on, after its consent to the seal; the enclave, proving and inclusion all spend it. `verb` says what a missed
 * one did not do.
 */
const windowLine = (verb: string) =>
	`Each transaction must be in an Aztec block at most ${SPEND_WINDOW_MIN} minutes after the block your wallet builds it on, its proof included. One that misses that ${verb} nothing, and your notes stay as they are.`

/** The window line of a sealed send. */
export const SPEND_WINDOW_LINE = windowLine("sends")

/** The window line of a sealed withdrawal. */
export const EXIT_WINDOW_LINE = windowLine("withdraws")

/**
 * The page keeps no record of a send past a reload, and a repeat may pick other notes than the first, as a note that
 * arrived since: both can land. No wait is named, since none shows the first can no longer land.
 */
export const REPEAT_SEND_LINE =
	"Check any earlier send in your wallet before you send again: another send from other notes can pay the recipient twice."

/** The window line and the repeat line, on a build whose private send the wallet seals; nothing elsewhere. */
export function SpendWindowNote() {
	const { source } = useApp()
	if (!sendNeedsSpendWallet(source.deployment)) return null
	return (
		<>
			<p className="text-xs text-ink-3">{SPEND_WINDOW_LINE}</p>
			<p className="text-xs text-ink-3">{REPEAT_SEND_LINE}</p>
		</>
	)
}

/** What a failed send says, with its hash when it has one and its revert reason when listed. */
export function FailedCallout({
	code,
	reason,
	txHash,
	facts,
	prefix = "",
}: {
	code: UiCode
	reason?: string
	txHash?: Hex
	facts?: AspRecordFacts
	prefix?: string
}) {
	const { source } = useApp()
	return (
		<Callout tone="bad" title={UNCONFIRMED.has(code) ? "Not confirmed" : "It did not go through"} role="alert">
			<p>
				{prefix}
				{failureMessageOf(code, pageOffers(source.deployment), facts)}
			</p>
			{txHash ? <p className="font-mono text-meta">Transaction {shortHex(txHash)}</p> : null}
			<RevertLine reason={reason} />
		</Callout>
	)
}

/**
 * While a send is out, its form gives way to what it carries: an editable form would show values other
 * than the ones the wallet is asking about.
 */
function SendingView({ summary, stage, waiting }: { summary: readonly Fact[]; stage: Stage; waiting: boolean }) {
	const copy = waiting ? LIST_WAIT_COPY : STAGE_COPY[stage]
	return (
		<>
			<Facts facts={summary} />
			<Callout tone="wait" busy role="status" title={copy.title}>
				{copy.body}
				{stage === "preparing" ? null : " Closing this window does not stop it."}
			</Callout>
		</>
	)
}

/**
 * The dialog frame every action shares: its form, then the outcome with what to do next. A success names what
 * landed from the attempt that landed, which a later landing makes an earlier attempt than the form shows.
 */
export function ActionShell({ title, description, action, state, onClose, done, unread = UNREAD, after, children }: ShellProps) {
	return (
		<Modal
			open
			onOpenChange={(o) => !o && onClose()}
			title={title}
			description={description}
			data-testid="action-dialog"
			data-action={action}
			data-state={state.kind}
		>
			{state.kind === "done" ? (
				<>
					<Callout tone="ok" title="Sent" role="status">
						{state.read ? (typeof done === "string" ? done : done(state.landed)) : unread}
					</Callout>
					<Facts facts={state.landed.request.summary} />
					{after?.(state.landed)}
				</>
			) : state.kind === "sending" ? (
				<SendingView summary={state.summary} stage={state.stage} waiting={state.waiting === true} />
			) : (
				children
			)}
			{state.kind === "failed" ? <FailedCallout {...state} /> : null}
			<div className="flex justify-end">
				<ActionButton onClick={onClose}>{state.kind === "done" || handedOff(state) ? "Close" : "Cancel"}</ActionButton>
			</div>
		</Modal>
	)
}

/** What a landed unshield says next: withdraw from the public balance, or, where the build refuses that, what is left. */
export const unshieldDone = (d: Pick<Deployment, "checkedHub" | "noExitCosigner">): string =>
	offersExits(d)
		? "Unshielded. The amount is in your public balance; withdraw it to Ethereum from there."
		: "Unshielded. The amount is in your public balance on Aztec, where you can shield it again or pay a request with it."
