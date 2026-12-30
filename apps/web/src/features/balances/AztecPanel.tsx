import { useApp, usePageMessage } from "../../app/context"
import { useAllowList, useAllowListProgress, useBalances, useBalancesCut, usePublicBalance } from "../../app/queries"
import type { AztecAddress } from "../../data/stack-types"
import { isPinFailure } from "../../data/errors"
import { listPost } from "../../data/list-post"
import { accountName } from "../../data/wallet/types"
import { chainAge, REPOSTED_ON_CHANGE } from "../../data/model"
import { pendingPrivate } from "../../data/pending"
import { ActionButton, Amount, Callout, Disclosure, EmptyState, Loading, Panel, StateBadge, shortHex, type Tone } from "../../ui"
import { SignerStop } from "../bridge/SignerStop"
import { AztecConnect } from "../connect/AztecConnect"
import { type LabelAction, LabelRow, LabelRowSkeleton } from "./LabelRow"
import { busyReasonId, ExpiredNotices, LandedNotices, TxStatus } from "./Pending"
import { PublicNotes } from "./PublicNotes"
import { type PublicAction, PublicRow } from "./PublicRow"
import { pinFailure, useLabelsReason, useRequestReason, useSendReason, WALLET_READ_FAILED } from "./reasons"
import { Requests } from "./Requests"
import { ShowMore } from "./ShowMore"

/**
 * What an action is on, never what it can spend: its dialog reads that from the live balances. `send`,
 * `unshield-labels` and `exit-labels` pay from whichever labels they take; `request` opens a payment request to
 * the account; `unshield-public-notes` spends one label's public notes.
 */
export type HomeAction =
	| { kind: LabelAction; label: bigint }
	| { kind: "unshield-public-notes"; label: bigint }
	| { kind: PublicAction }
	| { kind: "send" }
	| { kind: "unshield-labels" }
	| { kind: "exit-labels" }
	| { kind: "request" }

const CAP = "text-cap font-bold tracking-[0.06em] text-ink-3 uppercase"

// A grant drops a contract whole when any of its asked scopes is missing, so a wallet that left out one
// token method withholds every read and send on the token until the whole request is granted again.
const PARTIAL_GRANT =
	"Your Aztec wallet did not allow everything this page asks for on the token contract, so the page can neither read nor move your token here. Nothing is lost: disconnect, connect again, and allow the whole request."

/** The tree build a check is running, with the only way to stop it. */
function AllowListProgressLine() {
	const { source } = useApp()
	const p = useAllowListProgress(source)
	if (p === null) return null
	return (
		<span data-testid="allow-list-progress" className="flex flex-wrap items-center gap-2 text-meta text-ink-2" role="status">
			{p.total === 0
				? "Checking the allow list…"
				: `Checking the allow list: ${p.hashed.toLocaleString("en")} of ${p.total.toLocaleString("en")} hashed`}
			<ActionButton onClick={() => source.allowList.cancel()}>Cancel</ActionButton>
		</span>
	)
}

/**
 * The list's state on a short badge and the rest as text that wraps: the whole sentence on one nowrap
 * badge was wider than a phone's column and pushed the page sideways.
 */
function ListLine({ tone, state, detail, hint, post }: { tone: Tone; state: string; detail?: string; hint?: string; post?: string }) {
	return (
		<span
			className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1"
			{...(post ? { "data-testid": "allow-list-age", "data-post": post } : {})}
		>
			<StateBadge tone={tone}>{state}</StateBadge>{" "}
			{detail ? (
				<span className="text-meta text-ink-2" {...(hint ? { title: hint } : {})}>
					{detail}
				</span>
			) : null}
		</span>
	)
}

function AllowListLine() {
	const { source } = useApp()
	const allow = useAllowList(source, true)
	if (allow.isError) return <ListLine tone="bad" state="Allow list unreadable" detail="refresh to try again" />
	if (!allow.data) return <ListLine tone="neutral" state="Reading the allow list" />
	const { record, nowSec } = allow.data
	const post = listPost(record)
	if (post === "posted")
		return (
			<ListLine
				tone="ok"
				state={`Allow list #${record.sequence}`}
				detail={`posted ${chainAge(record.rootTime, nowSec).text}`}
				hint={REPOSTED_ON_CHANGE}
				post={post}
			/>
		)
	return post === "resetting" ? (
		<ListLine tone="wait" state={`Allow list #${record.sequence} being reset`} detail="wait for its next post" post={post} />
	) : (
		<ListLine tone="wait" state="No allow list posted yet" detail="wait for its first post" post={post} />
	)
}

function PrivateBalances({ account, onAction }: { account: AztecAddress; onAction(a: HomeAction): void }) {
	const { source, aztec, refusal, refresh } = useApp()
	const say = usePageMessage()
	const refused = refusal("balances")
	const balances = useBalances(aztec, account, refused === null)
	const allow = useAllowList(source, true)
	const checkAgain = () => {
		if (allow.data) source.allowList.checkAgain(allow.data)
		refresh()
	}
	if (refused)
		return (
			<Callout tone="attn" title="Your balances are hidden from this page">
				{refused === "NOT_GRANTED" ? PARTIAL_GRANT : say(refused)}
			</Callout>
		)
	if (balances.isPending)
		return (
			<Loading status="Reading your private balances…" paused={balances.isPaused}>
				<LabelRowSkeleton />
			</Loading>
		)
	if (balances.isError)
		return (
			<Callout tone="bad" title="We could not read your private balances" role="alert">
				<p>{pinFailure(balances.error) ?? WALLET_READ_FAILED}</p>
				<div className="mt-2">
					<ActionButton onClick={() => void balances.refetch()}>Try again</ActionButton>
				</div>
			</Callout>
		)
	if (balances.data.length === 0)
		return <EmptyState title="No private balance on this account yet">Bridge a note from the pool to start.</EmptyState>
	return (
		<ul className="grid gap-2">
			{balances.data.map((b) => (
				<LabelRow
					key={b.label.toString()}
					balance={b}
					allow={allow.data}
					onAction={(kind, { label }) => onAction({ kind, label })}
					onCheckAgain={checkAgain}
				/>
			))}
		</ul>
	)
}

/**
 * That the private list, and the total with it, stop at the labels read so far, with Show more. It stands outside
 * Notes, so it stays in sight with Notes closed, and shows whenever the total does.
 */
function LabelsCut({ account }: { account: AztecAddress }) {
	const { aztec, refusal } = useApp()
	const refused = refusal("balances") !== null
	const read = useBalances(aztec, account, !refused)
	const cut = useBalancesCut(aztec, account, !refused)
	if (refused || !cut || !read.data || isPinFailure(read.error)) return null
	return (
		<Callout tone="bad" title="Not every label is listed">
			<p>
				This account holds more labels than this page has read, so labels received later are missing from Notes and from the total.
			</p>
			<ShowMore list="balances" account={account} />
		</Callout>
	)
}

/**
 * The account's Send, Unshield and Withdraw to Ethereum, once it holds a label; which labels pay is each dialog's
 * to work out, by the labels' own rows' gates.
 */
function LabelsButtons({ account, onAction }: { account: AztecAddress; onAction(a: HomeAction): void }) {
	const { aztec, refusal } = useApp()
	const sendReason = useSendReason()
	const labelsReason = useLabelsReason()
	const refused = refusal("balances") !== null
	const balances = useBalances(aztec, account, !refused)
	if (refused || !balances.data || balances.data.length === 0 || isPinFailure(balances.error)) return null
	const reason = sendReason()
	const unshield = labelsReason("unshield")
	const exit = labelsReason("exitPrivate")
	return (
		<div className="flex flex-wrap items-start gap-1.5" data-testid="labels-actions">
			<ActionButton
				variant="primary"
				disabledReason={reason}
				sharedReasonId={busyReasonId(reason)}
				onClick={() => onAction({ kind: "send" })}
			>
				Send
			</ActionButton>
			<ActionButton
				disabledReason={unshield}
				sharedReasonId={busyReasonId(unshield)}
				onClick={() => onAction({ kind: "unshield-labels" })}
			>
				Unshield
			</ActionButton>
			<ActionButton disabledReason={exit} sharedReasonId={busyReasonId(exit)} onClick={() => onAction({ kind: "exit-labels" })}>
				Withdraw to Ethereum
			</ActionButton>
		</div>
	)
}

function RequestSection({ account, onAction }: { account: AztecAddress; onAction(a: HomeAction): void }) {
	const reason = useRequestReason()()
	return (
		<>
			<p className={CAP}>Requests</p>
			<div>
				<ActionButton disabledReason={reason} sharedReasonId={busyReasonId(reason)} onClick={() => onAction({ kind: "request" })}>
					Request a payment
				</ActionButton>
			</div>
			<Requests account={account} />
		</>
	)
}

function PrivateTotal({ account }: { account: AztecAddress }) {
	const { source, aztec, refusal, tx } = useApp()
	const refused = refusal("balances") !== null
	// A disabled query still hands back what an earlier connection read; a refused read shows none of it, nor does one
	// the wallet's discovery pin failed, whose wallet's notes the page no longer trusts.
	const read = useBalances(aztec, account, !refused)
	const cut = useBalancesCut(aztec, account, !refused)
	const balances = read.data
	if (refused || !balances || isPinFailure(read.error)) return null
	const delta = pendingPrivate(tx.activity, account)
	const total = balances.reduce((sum, b) => sum + b.balance, delta)
	const qualifier = ["private", ...(delta === 0n ? [] : ["pending"]), ...(cut ? ["labels read so far"] : [])].join(", ")
	return (
		<Amount
			value={total > 0n ? total : 0n}
			decimals={source.deployment.decimals}
			symbol={source.deployment.symbol}
			qualifier={qualifier}
			size="total"
		/>
	)
}

function Balances({ account, onAction }: { account: AztecAddress; onAction(a: HomeAction): void }) {
	const { aztec, refusal, refresh, tx, eth } = useApp()
	const pubRefused = refusal("publicBalance") !== null
	const pub = usePublicBalance(aztec, account, !pubRefused)
	// After the pin fails a read, the wallet's earlier answer is no longer the page's to show.
	const pinBroken = isPinFailure(pub.error)
	// The one place a held send is read again: a hold ends only on a Refresh the user makes.
	const reread = () => {
		void tx.check()
		refresh()
	}
	return (
		<div className="mt-4 grid gap-2">
			{/* Signed in, the pool panel says it once. Signed out, the page re-checks only by hand, so the stop and its Check
			    again stand here, beside the ragequit and Send the verdict closes. */}
			{eth.status.kind === "in" ? null : <SignerStop />}
			<div className="flex flex-wrap items-center justify-between gap-2">
				<AllowListLine />
				<ActionButton onClick={reread}>Refresh</ActionButton>
			</div>
			<AllowListProgressLine />
			<TxStatus account={account} />
			<LandedNotices account={account} />
			<ExpiredNotices account={account} />
			<p className={CAP}>Private</p>
			<LabelsButtons account={account} onAction={onAction} />
			<LabelsCut account={account} />
			<Disclosure title="Notes" data-testid="notes">
				<PrivateBalances account={account} onAction={onAction} />
			</Disclosure>
			<PublicNotes account={account} onUnshield={(label) => onAction({ kind: "unshield-public-notes", label })} />
			<p className={CAP}>Public</p>
			<PublicRow
				amount={pubRefused || pinBroken ? undefined : pub.data}
				unreadable={!pubRefused && pub.isError && (pub.data === undefined || pinBroken)}
				failure={pinFailure(pub.error)}
				onAction={(kind) => onAction({ kind })}
			/>
			<RequestSection account={account} onAction={onAction} />
		</div>
	)
}

export function AztecPanel({ onAction }: { onAction(a: HomeAction): void }) {
	const { connect, connection, aztecAccount: account } = useApp()
	return (
		<Panel
			data-testid="connect-panel"
			data-state={connect.step.kind}
			data-account={account ?? undefined}
			title="Aztec"
			subtitle={account && connection ? `${accountName(connection, account)} · ${shortHex(account)}` : "Private balances, by label."}
			aside={account ? <PrivateTotal account={account} /> : undefined}
		>
			<AztecConnect />
			{account ? <Balances account={account} onAction={onAction} /> : null}
		</Panel>
	)
}
