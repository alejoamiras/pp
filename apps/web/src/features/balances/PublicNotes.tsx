import { useApp } from "../../app/context"
import { offersPrivateExits } from "../../data/capabilities"
import { usePublicNotes, usePublicNotesCut } from "../../app/queries"
import { pendingDelta, pendingPublicNotes } from "../../data/pending"
import type { LabelBalance } from "../../data/ports"
import type { AztecAddress } from "../../data/stack-types"
import { ActionButton, Amount, Callout, LabelChip } from "../../ui"
import { busyReasonId, PendingAmount } from "./Pending"
import { ShowMore } from "./ShowMore"
import { pinFailure, useActionReason, WALLET_READ_FAILED } from "./reasons"

const CAP = "text-cap font-bold tracking-[0.06em] text-ink-3 uppercase"

/** The section's one line: what public notes can do, and their way out. */
export const PUBLIC_NOTES_LINE =
	"Usable on Aztec, but not through the protected exit to Ethereum; Unshield moves it back to your public balance."

/** The same line on a page that offers no exit, which names none. */
const PUBLIC_NOTES_LINE_NO_EXITS = "Usable on Aztec; Unshield moves it back to your public balance."

/** One label's public notes. Unshield is its only action: no protected spend can select these notes. */
function PublicNoteRow({ balance, onUnshield }: { balance: LabelBalance; onUnshield(label: bigint): void }) {
	const { tx, aztecAccount } = useApp()
	const reason = useActionReason()("unshieldPublicNotes")
	const delta = pendingDelta(tx.activity, aztecAccount, { publicNote: balance.label })
	return (
		<li
			data-testid="public-note-row"
			data-label={balance.label.toString()}
			className="grid gap-2 rounded-row border border-edge bg-glass-2 px-3 py-2.5"
		>
			<div className="flex flex-wrap items-center justify-between gap-2.5">
				<LabelChip label={balance.label} />
				<PendingAmount value={balance.balance} delta={delta} />
			</div>
			<div className="flex flex-wrap items-start gap-1.5">
				<ActionButton disabledReason={reason} sharedReasonId={busyReasonId(reason)} onClick={() => onUnshield(balance.label)}>
					Unshield
				</ActionButton>
			</div>
		</li>
	)
}

/** The label a pending shield or payment to this account creates, unknown until it is read: a dashed row with no chip and no actions. */
function NewPublicNotePending({ delta }: { delta: bigint }) {
	return (
		<li data-testid="new-public-note-pending" className="grid gap-2 rounded-row border border-dashed border-edge px-3 py-2.5">
			<div className="flex flex-wrap items-center justify-between gap-2.5">
				<span className="text-meta font-semibold text-ink-2">New label</span>
				<PendingAmount value={0n} delta={delta} />
			</div>
			<p className="text-xs text-ink-3">It shows here with its own label once it lands and the page reads it.</p>
		</li>
	)
}

function PublicNotesTotal({ account, rows }: { account: AztecAddress; rows: readonly LabelBalance[] }) {
	const { source, tx } = useApp()
	const delta = pendingPublicNotes(tx.activity, account)
	const total = rows.reduce((sum, b) => sum + b.balance, delta)
	return (
		<Amount
			value={total > 0n ? total : 0n}
			decimals={source.deployment.decimals}
			symbol={source.deployment.symbol}
			qualifier={delta === 0n ? "in public notes" : "in public notes, pending"}
		/>
	)
}

/**
 * The account's shield births and paid requests, apart from its private labels: the token keeps them in a set of
 * their own, which only their unshield spends. Nothing shows while the read is refused or pending, or while the
 * account holds none and none is on the way; a refused read is the private balances' to explain, since a grant keeps
 * or drops the token's scopes together.
 */
export function PublicNotes({ account, onUnshield }: { account: AztecAddress; onUnshield(label: bigint): void }) {
	const { aztec, refusal, tx, source } = useApp()
	const refused = refusal("publicNotes") !== null
	const notes = usePublicNotes(aztec, account, !refused)
	const cut = usePublicNotesCut(aztec, account, !refused)
	const born = pendingDelta(tx.activity, account, "new-public-note")
	if (refused) return null
	if (notes.isError)
		return (
			<section data-testid="public-notes" className="grid gap-2">
				<p className={CAP}>Public notes</p>
				<Callout tone="bad" title="We could not read your public notes" role="alert">
					<p>{pinFailure(notes.error) ?? WALLET_READ_FAILED}</p>
					<div className="mt-2">
						<ActionButton onClick={() => void notes.refetch()}>Try again</ActionButton>
					</div>
				</Callout>
			</section>
		)
	const rows = notes.data ?? []
	if (rows.length === 0 && born === 0n) return null
	return (
		<section data-testid="public-notes" className="grid gap-2">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<p className={CAP}>Public notes</p>
				<PublicNotesTotal account={account} rows={rows} />
			</div>
			<p className="text-xs text-ink-3">{offersPrivateExits(source.deployment) ? PUBLIC_NOTES_LINE : PUBLIC_NOTES_LINE_NO_EXITS}</p>
			{cut ? (
				<Callout tone="bad" title="Not every label is listed">
					<p>
						This account holds more labels of public notes than this page has read, so some are missing here and from the total.
					</p>
					<ShowMore list="publicNotes" account={account} />
				</Callout>
			) : null}
			<ul className="grid gap-2">
				{rows.map((b) => (
					<PublicNoteRow key={b.label.toString()} balance={b} onUnshield={onUnshield} />
				))}
				{born === 0n ? null : <NewPublicNotePending delta={born} />}
			</ul>
		</section>
	)
}
