import { useQueryClient } from "@tanstack/react-query"
import { type ReactNode, useState } from "react"
import type { Address } from "viem"
import { type CollectFailure, useApp, usePageOffers } from "../../app/context"
import { useLive } from "../../app/live"
import { exitKey, useExitStatus, useExits, useExitViews } from "../../app/queries"
import type { ExitStatus } from "../../data/stack-types"
import { collectsAfterFinality, offersCollect, offersExits, offersRagequit } from "../../data/capabilities"
import { PAYEE_MESSAGES } from "../../data/errors"
import { inputPrompt, parsePayee } from "../../data/parse"
import type { ExitBody, ExitRow as ListedRow, ExitView } from "../../data/ports"
import {
	ActionButton,
	Amount,
	Bone,
	Callout,
	EmptyState,
	Field,
	LabelChip,
	Loading,
	Panel,
	SkeletonRow,
	StateBadge,
	shortHex,
	type Tone,
} from "../../ui"
import { SignerStop } from "../bridge/SignerStop"
import { CollectAll } from "./CollectAll"
import { afterRetry, collectHandoff, collectMessage, failureOf, pendingOf, REFRESH_FIRST, unconfirmed, unread } from "./collect"
import { type CollectFrom, CollectReview, cannotCollect, TxHashes, useCollectClosed } from "./CollectReview"

const STATUS: Record<ExitStatus, { text: string; tone: Tone; note: string }> = {
	proving: {
		text: "Waiting for an epoch proof",
		tone: "wait",
		note: "The exit is on Aztec. It can be collected once its epoch is proven, or, if an identical exit was paid in its place, once that exit's epoch is; on a local chain that can be the next block.",
	},
	ready: { text: "Ready to collect", tone: "attn", note: "Collecting sends one Ethereum transaction from your selected account." },
	settled: { text: "Collected", tone: "ok", note: "Paid out on Ethereum." },
}

type Failed = CollectFailure
type Collect = { kind: "idle" } | { kind: "collecting" } | ({ kind: "failed" } & Failed)

function useCollect(view: ExitView) {
	const { source, live, collecting, leftOut, refreshAfterTx, addPayee } = useApp()
	const key = exitKey(view)
	const collect = async (from: CollectFrom) => {
		// Kept listed when the person switches accounts to collect from another, as a failure may ask.
		addPayee(view.ticket.payee)
		// A retry that ends in anything but a payout must not hide an earlier collect that may still land.
		const before = collecting.failure(key)
		const on = collectHandoff(live, from, [view.ticket.payee])
		await collecting.run(key, async () => {
			try {
				await source.exits.settle(view.ticket, { sender: from.sender, demo: from.demo }, { handoff: on.handoff })
				leftOut.clear([key])
				return undefined
			} catch (err) {
				return afterRetry(before, failureOf(err, on.refused()))
			} finally {
				refreshAfterTx()
			}
		})
	}
	const failed = collecting.failure(key)
	const state: Collect = collecting.has(key) ? { kind: "collecting" } : failed ? { kind: "failed", ...failed } : { kind: "idle" }
	return { state, collect, earlier: pendingOf(failed), unread: unread(failed) }
}

const DEMO_COLLECT_NOTE = "Collecting sends one Ethereum transaction from the local demo's dev account, no wallet."

/** The earlier collects that may still pay a failed retry's exit out, by transaction or as unread. */
function EarlierNote({ failed }: { failed: Failed }) {
	if (!failed.earlier && !failed.unreadEarlier) return null
	return (
		<span className="mt-1 block">
			{failed.earlier ? (
				<>
					{failed.earlier.length === 1 ? "An earlier collect, transaction" : "Earlier collects, transactions"}{" "}
					<TxHashes hashes={failed.earlier} />, may still pay this exit out.{" "}
				</>
			) : null}
			{failed.unreadEarlier ? "An earlier collect this page has no transaction for may still pay this exit out. " : null}
			{REFRESH_FIRST}
		</span>
	)
}

function CollectFailed({ failed }: { failed: Failed }) {
	const page = usePageOffers()
	const held = unconfirmed(failed) || failed.earlier || failed.unreadEarlier
	return (
		<Callout tone="bad" title={held ? "Not confirmed" : "Not collected"} role="alert">
			{collectMessage(failed, page)}
			{failed.txHash ? (
				<span className="mt-1 block font-mono" title={failed.txHash}>
					Transaction {shortHex(failed.txHash)}
				</span>
			) : null}
			<EarlierNote failed={failed} />
		</Callout>
	)
}

/** A proving exit's note on a page that cannot collect: true before its proof, unlike the ready button's reason. */
export const PROVING_UNCOLLECTABLE = "This page can't collect exits, so it can't pay this one out once its epoch is proven."

/** A proving exit's note where the enclave signer's policy co-signs collects (`collectsAfterFinality`). */
export const PROVING_UNTIL_FINAL =
	"The exit is on Aztec. It can be collected once its epoch is proven and Ethereum has finalized that proof, since the bridge's enclave signer co-signs only what Ethereum has finalized; if an identical exit was paid in its place, also once that exit's epoch is proven."

/** A proving exit's badge where the enclave signer's policy co-signs collects (`collectsAfterFinality`). */
const PROVING_UNTIL_FINAL_BADGE = "Waiting for a finalized epoch proof"

/**
 * A row's note, `null` for none. Where the page cannot collect, a ready exit's button carries the reason and a proving
 * one, with no button, says it in place of the promise to collect.
 */
function noteOf(status: ExitStatus, fromDemo: boolean, closed: string | undefined, final: boolean): string | null {
	if (status === "ready") return closed ? null : fromDemo ? DEMO_COLLECT_NOTE : STATUS.ready.note
	if (status !== "proving") return STATUS[status].note
	return closed ? PROVING_UNCOLLECTABLE : final ? PROVING_UNTIL_FINAL : STATUS.proving.note
}

function ReadExit({ view }: { view: ExitView }) {
	const { source, live } = useApp()
	const { state, collect, earlier, unread: unreadEarlier } = useCollect(view)
	const [reviewing, setReviewing] = useState(false)
	const s = STATUS[view.status]
	const fromDemo = useLive(live).demo && source.l1.demo !== undefined
	const closed = cannotCollect(source.deployment)
	const shut = useCollectClosed()
	const final = collectsAfterFinality(source.deployment)
	const note = noteOf(view.status, fromDemo, closed, final)
	const badge = view.status === "proving" && final ? PROVING_UNTIL_FINAL_BADGE : s.text
	const collecting = view.status === "ready" && state.kind === "collecting"
	return (
		<ExitItem body={view.ticket} rowKey={exitKey(view)} status={view.status} badge={<StateBadge tone={s.tone}>{badge}</StateBadge>}>
			{collecting ? (
				<Callout tone="wait" busy role="status" title="Collecting on Ethereum">
					This row updates once it is mined.
				</Callout>
			) : (
				<>
					{note === null ? null : <p className="text-xs text-ink-3">{note}</p>}
					{view.status === "ready" ? (
						<ActionButton variant="primary" disabledReason={shut} onClick={() => setReviewing(true)}>
							Collect on Ethereum
						</ActionButton>
					) : null}
				</>
			)}
			{reviewing && view.status === "ready" ? (
				<CollectReview
					view={view}
					earlier={earlier}
					unread={unreadEarlier}
					onClose={() => setReviewing(false)}
					onConfirm={(from) => {
						setReviewing(false)
						void collect(from)
					}}
				/>
			) : null}
			{/* A failure read before the exit was settled says nothing once the chain shows it paid. */}
			{state.kind === "failed" && view.status !== "settled" ? <CollectFailed failed={state} /> : null}
		</ExitItem>
	)
}

/** One exit's row: what its ticket event says, its status badge, and what can be done with it. */
function ExitItem(p: { body: ExitBody; rowKey: string; status: string; badge: ReactNode; children?: ReactNode }) {
	const { source } = useApp()
	const { body } = p
	return (
		<li
			data-testid="exit-row"
			data-key={p.rowKey}
			data-status={p.status}
			className="grid gap-2 rounded-row border border-edge bg-glass-2 px-3 py-2.5"
		>
			<div className="flex flex-wrap items-center justify-between gap-2.5">
				<span className="flex flex-wrap items-center gap-2">
					<span className="font-semibold">
						{body.kind === "ragequit" ? "Leave to Ethereum (ragequit)" : "Withdraw to Ethereum"}
					</span>
					{body.kind === "ragequit" ? <LabelChip label={body.label} /> : null}
				</span>
				<Amount exact value={body.amount} decimals={source.deployment.decimals} symbol={source.deployment.symbol} />
			</div>
			<div className="flex flex-wrap items-center gap-2 text-meta text-ink-2">
				{p.badge}
				<span className="font-mono" title={body.payee}>
					to {shortHex(body.payee)}
				</span>
			</div>
			{p.children}
		</li>
	)
}

/** A row whose ticket or status could not be read: it offers nothing until a Refresh reads it. */
function UnreadableExit({ row }: { row: ListedRow }) {
	return (
		<ExitItem
			body={row.body}
			rowKey={exitKey(row)}
			status="unreadable"
			badge={<StateBadge tone="bad">Status could not be read</StateBadge>}
		>
			<p className="text-xs text-ink-3">Refresh to read it again.</p>
		</ExitItem>
	)
}

/** A listed exit. Its status is read on its own, so a row that cannot be read leaves every other row as it is. */
function ExitRow({ row }: { row: ListedRow }) {
	return row.ticket === null ? <UnreadableExit row={row} /> : <ExitWithStatus row={{ ...row, ticket: row.ticket }} />
}

function ExitWithStatus({ row }: { row: ListedRow & { ticket: ExitView["ticket"] } }) {
	const { source } = useApp()
	const status = useExitStatus(source, row)
	// A failed read keeps its last data, which must not offer a Collect the chain may no longer allow.
	if (status.isError) return <UnreadableExit row={row} />
	if (status.data !== undefined) return <ReadExit view={{ key: row.key, ticket: row.ticket, status: status.data }} />
	return <ExitItem body={row.body} rowKey={exitKey(row)} status="checking" badge={<StateBadge tone="neutral">Checking</StateBadge>} />
}

function PayeeLookup({ onAdd }: { onAdd(p: Address): void }) {
	const { source } = useApp()
	const [text, setText] = useState("")
	const parsed = parsePayee(text, source.deployment.portal)
	return (
		<div className="grid gap-2">
			<Field
				label="Look up exits for another payee"
				value={text}
				onValue={setText}
				error={text !== "" && !parsed.ok ? PAYEE_MESSAGES[parsed.reason] : undefined}
				aside={
					<ActionButton prompt={inputPrompt(text, parsed.ok, "payee")} onClick={() => parsed.ok && onAdd(parsed.payee)}>
						Look up
					</ActionButton>
				}
			/>
		</div>
	)
}

/** Where exits come from, by what the page offers: Withdraw, the ragequit, or neither. */
function emptyNote(d: Parameters<typeof offersExits>[0]): string {
	if (offersExits(d)) return "Exits you start from a label or your public balance show here."
	return offersRagequit(d) ? "Exits you start from a label show here." : "Exits that pay you or a payee you look up show here."
}

/** Exits are read from the chain for each payee: the pool owner, the selected account and any payee used or looked up here. */
export function ExitsScreen() {
	const { source, live, payees, addPayee } = useApp()
	const { owner, account } = useLive(live)
	const all = [...new Set([owner, account, ...payees].filter((p): p is Address => p !== null))]
	const exits = useExits(source, all)
	const views = useExitViews(source, exits.rows)
	const client = useQueryClient()
	return (
		<Panel
			data-testid="exits-screen"
			title="Exits"
			subtitle={
				offersCollect(source.deployment)
					? "Leaving to Ethereum takes two steps: the exit on Aztec, then collecting it on Ethereum."
					: "This page offers no withdrawals to Ethereum. Exits made elsewhere that pay you show here."
			}
		>
			<div className="grid gap-3">
				<SignerStop />
				{all.length === 0 ? (
					<EmptyState title="No payee to look up">Connect your Ethereum wallet, or enter a payee below.</EmptyState>
				) : null}
				{exits.failed.map((f) => (
					<Callout key={f.payee} tone="bad" title={`We could not read the exits paying ${shortHex(f.payee)}`} role="alert">
						<p>Check your connection, then try again.</p>
						<div className="mt-2">
							<ActionButton onClick={() => void f.refetch()}>Try again</ActionButton>
						</div>
					</Callout>
				))}
				{exits.pending ? (
					<Loading status="Reading your exits…" paused={exits.paused}>
						<SkeletonRow lead="h-5 w-48">
							<Bone className="my-0.5 h-3 w-2/3" />
						</SkeletonRow>
					</Loading>
				) : null}
				{all.length > 0 && !exits.pending && exits.failed.length === 0 && exits.rows.length === 0 ? (
					<EmptyState title="No exits yet">{emptyNote(source.deployment)}</EmptyState>
				) : null}
				<CollectAll views={views} />
				{exits.rows.length > 0 ? (
					<ul className="grid gap-2">
						{exits.rows.map((v) => (
							<ExitRow key={exitKey(v)} row={v} />
						))}
					</ul>
				) : null}
				<div className="flex flex-wrap gap-2">
					<ActionButton onClick={() => void client.invalidateQueries({ queryKey: ["exits"] })}>Refresh</ActionButton>
				</div>
				<PayeeLookup onAdd={addPayee} />
			</div>
		</Panel>
	)
}
