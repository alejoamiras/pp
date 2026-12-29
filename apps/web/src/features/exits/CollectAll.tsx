import { MULTICALL3 } from "@pp/bridge-core/batch"
import { useState } from "react"
import { flushSync } from "react-dom"
import type { Address } from "viem"
import { useApp, usePageOffers } from "../../app/context"
import { useLive } from "../../app/live"
import { exitKey, useSettleLimit } from "../../app/queries"
import type { ExitView } from "../../data/ports"
import type { SettlePlan } from "../../data/stack-types"
import { ActionButton, Amount, Callout, Facts, LabelChip, Modal, StateBadge, shortHex, type Tone } from "../../ui"
import { SwitchNetwork } from "../connect/SwitchNetwork"
import { collectMessage, REFRESH_FIRST, unconfirmed } from "./collect"
import { type BatchEnd, batchOrder, collectable, collectableByPayee, paidOut, runCollectAll, type TicketResult } from "./collect-batch"
import { SignerStop } from "../bridge/SignerStop"
import {
	type CollectFrom,
	DEMO_NOTE,
	EntryNote,
	LinkNote,
	linksOwner,
	OwnerBlock,
	refusal,
	sameAddress,
	useCollectClosed,
} from "./CollectReview"

type Phase =
	| { kind: "review" }
	| { kind: "sending"; from: CollectFrom; plan?: readonly SettlePlan[] }
	| ({ kind: "ended"; from: CollectFrom } & BatchEnd)

type TicketState = TicketResult["kind"] | "unconfirmed" | "sending"

const BADGE: Record<TicketState, { text: string; tone: Tone }> = {
	sending: { text: "In this transaction", tone: "wait" },
	collected: { text: "Collected", tone: "ok" },
	already: { text: "Already collected", tone: "ok" },
	refused: { text: "Left out", tone: "neutral" },
	failed: { text: "Not collected", tone: "bad" },
	unconfirmed: { text: "Not confirmed", tone: "attn" },
	busy: { text: "Already going out", tone: "bad" },
}

const totalOf = (views: readonly ExitView[]): bigint => views.reduce((sum, v) => sum + v.ticket.amount, 0n)

const exitsOf = (n: number) => `${n} ${n === 1 ? "exit" : "exits"}`

const stateOf = (r: TicketResult): TicketState => (r.kind === "failed" && unconfirmed(r.failure) ? "unconfirmed" : r.kind)

function TicketList({ views, states }: { views: readonly ExitView[]; states?: readonly TicketState[] }) {
	const { source } = useApp()
	return (
		<ul className="grid gap-1.5" aria-label="Exits to collect">
			{views.map((v, i) => {
				const state = states?.[i]
				return (
					<li
						key={exitKey(v)}
						data-testid="collect-all-ticket"
						data-key={exitKey(v)}
						data-state={state ?? "listed"}
						className="flex flex-wrap items-center justify-between gap-2 rounded-control bg-glass-2 px-2.5 py-1.5"
					>
						<span className="flex flex-wrap items-center gap-2">
							<span className="font-semibold">{v.ticket.kind === "ragequit" ? "Ragequit" : "Withdraw"}</span>
							{v.ticket.kind === "ragequit" ? <LabelChip label={v.ticket.label} /> : null}
							{state ? <StateBadge tone={BADGE[state].tone}>{BADGE[state].text}</StateBadge> : null}
						</span>
						<Amount exact value={v.ticket.amount} decimals={source.deployment.decimals} symbol={source.deployment.symbol} />
					</li>
				)
			})}
		</ul>
	)
}

function Summary({ views, sender }: { views: readonly ExitView[]; sender: Address | null }) {
	const { source } = useApp()
	return (
		<Facts
			facts={[
				{ key: "from", term: "Sent from", value: sender ?? "No Ethereum account", mono: sender !== null },
				{ key: "to", term: "Sent to (Multicall3)", value: MULTICALL3, mono: true },
				{ key: "payee", term: "Pays", value: views[0]?.ticket.payee ?? "", mono: true },
				{
					key: "total",
					term: `Total of ${exitsOf(views.length)}`,
					value: <Amount exact value={totalOf(views)} decimals={source.deployment.decimals} symbol={source.deployment.symbol} />,
				},
			]}
		/>
	)
}

const WALLET_NOTE =
	"Your wallet shows one call to Multicall3 at the address above, which then calls the bridge's portal once for each exit. It does not show a call to the portal itself."

/** The review: every exit and their total, then the same link note, owner warning and entry note as one collect, for exactly these exits. */
function Review(p: { views: readonly ExitView[]; onBack(): void; onConfirm(from: CollectFrom): void }) {
	const { source, live } = useApp()
	useLive(live)
	const ctx = live.context()
	const [accepted, setAccepted] = useState<Address | null>(null)
	const sender = ctx.account
	const payee = p.views[0]?.ticket.payee ?? null
	const ownerLink = linksOwner(
		ctx.owner,
		sender,
		p.views.map((v) => v.ticket.payee),
	)
	const asOwner = ownerLink && sameAddress(accepted, sender)
	const label = p.views.some((v) => v.ticket.kind === "ragequit")
	const reason = useCollectClosed() ?? refusal(sender, ctx.chainId === source.deployment.chainId, ownerLink && !asOwner)
	const count = p.views.length
	return (
		<>
			<Summary views={p.views} sender={sender} />
			<TicketList views={p.views} />
			<p className="text-xs text-ink-3">{WALLET_NOTE}</p>
			{ctx.demo && source.l1.demo ? <p className="text-xs text-ink-3">{DEMO_NOTE}</p> : null}
			<SignerStop />
			{sender === null || payee === null ? null : ownerLink ? (
				<OwnerBlock
					sender={sender}
					payee={payee}
					label={label}
					count={count}
					accepted={asOwner}
					onAccept={(yes) => setAccepted(yes ? sender : null)}
				/>
			) : (
				<LinkNote sender={sender} payee={payee} label={label} count={count} owner={sameAddress(ctx.owner, payee)} />
			)}
			<EntryNote count={count} />
			<div className="flex flex-wrap gap-2">
				<ActionButton onClick={p.onBack}>Back</ActionButton>
				<ActionButton
					variant="primary"
					disabledReason={reason}
					onClick={() =>
						sender !== null && ctx.chainId !== null && p.onConfirm({ sender, chainId: ctx.chainId, demo: ctx.demo, asOwner })
					}
				>
					Collect all {count}
				</ActionButton>
				<SwitchNetwork variant="secondary" />
			</div>
		</>
	)
}

function TxLine({ hash }: { hash: `0x${string}` | undefined }) {
	return hash ? (
		<span className="mt-1 block font-mono" title={hash}>
			Transaction {shortHex(hash)}
		</span>
	) : null
}

const count = (results: readonly TicketResult[], kind: TicketResult["kind"]) => results.filter((r) => r.kind === kind).length

function Outcome({ end }: { end: BatchEnd }) {
	const page = usePageOffers()
	const { results, failure } = end
	const n = results.length
	if (failure) {
		return (
			<Callout tone="bad" title={unconfirmed(failure) ? "Not confirmed" : "Not collected"} role="alert">
				{collectMessage(failure, page)}
				<TxLine hash={failure.txHash} />
			</Callout>
		)
	}
	if (results.some((r) => r.kind === "busy")) {
		return (
			<Callout tone="bad" title="Not collected" role="alert">
				A collect of one of these exits was already going out, so nothing was sent.
			</Callout>
		)
	}
	if (count(results, "refused") === n) {
		return (
			<Callout tone="attn" title="Nothing was sent" role="status">
				None of these exits could go in a batch yet. They stay listed: Collect on a row says why, and collects it once it can be.
				The next Collect all offers the other exits first.
			</Callout>
		)
	}
	const done = results.filter(paidOut).length
	const already = count(results, "already")
	const alreadyNote = already > 0 ? ` ${already} had already been collected by another transaction.` : ""
	if (done === n) {
		return (
			<Callout tone="ok" title={n === 1 ? "The exit is collected" : `All ${n} exits are collected`} role="status">
				{alreadyNote.trim() || null}
			</Callout>
		)
	}
	const failed = results.flatMap((r) => (r.kind === "failed" ? [r.failure] : []))
	const held = failed.some(unconfirmed)
	return (
		<Callout tone="attn" title={`${done} of ${n} collected`} role="status">
			{count(results, "refused") > 0
				? "Exits marked Left out were not in this transaction and stay listed: Collect on a row says why, and collects it once it can be. "
				: null}
			{failed.some((f) => !unconfirmed(f))
				? "Exits marked Not collected went out but did not pay, and can be collected again. "
				: null}
			{held
				? `Exits marked Not confirmed went out in the transaction below, which this page could not confirm. ${REFRESH_FIRST}`
				: null}
			{alreadyNote}
			<TxLine hash={failed.find((f) => f.txHash)?.txHash} />
		</Callout>
	)
}

/** What the wallet is about to be asked to sign, once the batch's plan is known. */
function Signing({ views, plan }: { views: readonly ExitView[]; plan: readonly SettlePlan[] | undefined }) {
	const { source } = useApp()
	const carried = views.filter((_, i) => plan?.[i]?.kind === "sending")
	if (!plan) {
		return (
			<Callout tone="wait" busy role="status" title="Collecting on Ethereum">
				Checking each exit again before your wallet asks you to confirm.
			</Callout>
		)
	}
	return (
		<Callout tone="wait" busy role="status" title="Collecting on Ethereum">
			Confirm the one transaction in your wallet. It collects {exitsOf(carried.length)},{" "}
			<Amount exact value={totalOf(carried)} decimals={source.deployment.decimals} symbol={source.deployment.symbol} />, through
			Multicall3 at <span className="break-all font-mono">{MULTICALL3}</span>.
			{carried.length < views.length ? ` ${views.length - carried.length} of the ${views.length} listed are not in it.` : null} This
			updates once it is mined.
		</Callout>
	)
}

/** The batch as it goes out and as it ended; what is left is offered again only as exits that can still be collected. */
function Sent(p: {
	views: readonly ExitView[]
	current: readonly ExitView[]
	limit: number
	phase: Exclude<Phase, { kind: "review" }>
	onClose(): void
	onRemaining(views: readonly ExitView[]): void
}) {
	const { collecting, leftOut } = useApp()
	const { phase } = p
	const results = phase.kind === "ended" ? phase.results : undefined
	const paid = new Set(p.views.filter((_, i) => results?.[i] && paidOut(results[i] as TicketResult)).map(exitKey))
	const payee = p.views[0]?.ticket.payee
	const remaining = batchOrder(
		leftOut,
		p.current.filter((v) => payee && sameAddress(v.ticket.payee, payee) && !paid.has(exitKey(v)) && collectable(collecting, v)),
	).slice(0, p.limit)
	const states = phase.kind === "ended" ? phase.results.map(stateOf) : phase.plan?.map((x) => x.kind)
	return (
		<>
			<Summary views={p.views} sender={phase.from.sender} />
			<TicketList views={p.views} {...(states ? { states } : {})} />
			{phase.kind === "sending" ? <Signing views={p.views} plan={phase.plan} /> : <Outcome end={phase} />}
			<div className="flex flex-wrap gap-2">
				<ActionButton onClick={p.onClose}>Close</ActionButton>
				{phase.kind === "ended" && remaining.length > 0 ? (
					<ActionButton variant="primary" onClick={() => p.onRemaining(remaining)}>
						Collect the remaining {remaining.length}
					</ActionButton>
				) : null}
			</div>
		</>
	)
}

function CollectAllDialog(p: {
	views: readonly ExitView[]
	current: readonly ExitView[]
	limit: number
	onClose(): void
	onRemaining(views: readonly ExitView[]): void
}) {
	const { source, live, collecting, leftOut, refreshAfterTx, addPayee } = useApp()
	const [phase, setPhase] = useState<Phase>({ kind: "review" })
	const start = async (from: CollectFrom) => {
		// Kept listed when the person switches accounts to collect from another, as a failure may ask.
		for (const v of p.views) addPayee(v.ticket.payee)
		setPhase({ kind: "sending", from })
		// Committed before it returns, so the dialog says what is sent before the wallet is asked to sign it.
		const onPlan = (plan: readonly SettlePlan[]) => flushSync(() => setPhase((ph) => (ph.kind === "sending" ? { ...ph, plan } : ph)))
		const end = await runCollectAll({ source, live, collecting, leftOut, refresh: refreshAfterTx }, p.views, from, onPlan)
		setPhase({ kind: "ended", from, ...end })
	}
	return (
		<Modal
			open
			onOpenChange={(open) => !open && p.onClose()}
			title="Collect all on Ethereum"
			description="One Ethereum transaction collects these exits together. Check who sends it before you confirm."
			data-testid="collect-all-review"
		>
			{phase.kind === "review" ? (
				<Review views={p.views} onBack={p.onClose} onConfirm={(from) => void start(from)} />
			) : (
				<Sent views={p.views} current={p.current} limit={p.limit} phase={phase} onClose={p.onClose} onRemaining={p.onRemaining} />
			)}
		</Modal>
	)
}

/**
 * One Collect all per payee with two or more exits that can be collected, where a batch can carry them:
 * one payee at a time, since one sender collecting for two payees would link them in public. Each
 * opening reviews its own list of at most `settleLimit` exits, the first in `batchOrder`.
 */
export function CollectAll({ views }: { views: readonly ExitView[] }) {
	const { source, collecting, leftOut } = useApp()
	const closed = useCollectClosed()
	const limit = useSettleLimit(source).data ?? 0
	const [open, setOpen] = useState<{ n: number; views: readonly ExitView[] } | null>(null)
	const reopen = (vs: readonly ExitView[]) => setOpen((o) => ({ n: (o?.n ?? 0) + 1, views: vs }))
	const groups = limit < 2 ? [] : [...collectableByPayee(collecting, leftOut, views).entries()].filter(([, vs]) => vs.length > 1)
	return (
		<>
			{groups.length > 0 ? (
				<div className="flex flex-wrap gap-2">
					{groups.map(([payee, vs]) => (
						<ActionButton
							key={payee}
							variant="primary"
							data-testid="collect-all"
							data-payee={payee}
							disabledReason={closed}
							onClick={() => reopen(vs.slice(0, limit))}
						>
							{vs.length > limit ? `Collect ${limit} of ${vs.length}` : `Collect all ${vs.length}`} paying{" "}
							{shortHex(vs[0]?.ticket.payee ?? payee)}
						</ActionButton>
					))}
				</div>
			) : null}
			{open ? (
				<CollectAllDialog
					key={open.n}
					views={open.views}
					current={views}
					limit={limit}
					onClose={() => setOpen(null)}
					onRemaining={reopen}
				/>
			) : null}
		</>
	)
}
