import { useQueryClient } from "@tanstack/react-query"
import { type ReactNode, useState } from "react"
import type { Address, Hash } from "viem"
import { type CollectFailure, useApp } from "../../app/context"
import { type LiveStore, useLive } from "../../app/live"
import { exitKey, useExitStatus, useExits } from "../../app/queries"
import type { ExitStatus } from "../../data/stack-types"
import { BridgeFailure, codeOf, isWalletRefusal, messageOf, PAYEE_MESSAGES, type UiCode } from "../../data/errors"
import { inputPrompt, parsePayee } from "../../data/parse"
import type { ExitBody, ExitRow as ListedRow, ExitView } from "../../data/ports"
import { bindL1Send } from "../../data/sends"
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
import { type CollectFrom, CollectReview, sameAddress, TxHashes } from "./CollectReview"

const STATUS: Record<ExitStatus, { text: string; tone: Tone; note: string }> = {
	proving: {
		text: "Waiting for the epoch proof",
		tone: "wait",
		note: "The exit is on Aztec. It can be collected once its epoch is proven; on a local chain that can be the next block.",
	},
	ready: { text: "Ready to collect", tone: "attn", note: "Collecting sends one Ethereum transaction from your selected account." },
	settled: { text: "Collected", tone: "ok", note: "Paid out on Ethereum." },
}

type Failed = CollectFailure
type Collect = { kind: "idle" } | { kind: "collecting" } | ({ kind: "failed" } & Failed)

/** The Ethereum transaction a coded failure names, read as untrusted and lower-cased so one transaction has one spelling. */
const hashOf = (err: unknown): Hash | undefined => {
	const h = typeof err === "object" && err !== null ? (err as { l1TxHash?: unknown }).l1TxHash : undefined
	return typeof h === "string" && /^0x[0-9a-fA-F]{64}$/.test(h) ? (h.toLowerCase() as Hash) : undefined
}

function failureOf(err: unknown, refused: "owner" | "context" | null): Failed {
	if (refused === "owner") return { code: "SENDER_IS_OWNER" }
	if (refused === "context") return { code: "CONTEXT_CHANGED" }
	if (isWalletRefusal(err)) return { code: "WALLET_REJECTED" }
	const txHash = hashOf(err)
	return { code: codeOf(err) ?? "RPC_FAILED", ...(txHash ? { txHash } : {}) }
}

/**
 * The collect's handoff: the confirmed sender, chain and demo choice, and the owner's address only
 * with the user's yes to it, since the owner may have signed in since the review.
 */
function collectHandoff(live: LiveStore, from: CollectFrom) {
	const bound = bindL1Send(live.context, from.sender, from.chainId, from.demo)
	let owner = false
	return {
		handoff() {
			if (!from.asOwner && sameAddress(live.context().owner, from.sender)) {
				owner = true
				throw new BridgeFailure("SENDER_IS_OWNER")
			}
			bound.handoff()
		},
		refused: (): "owner" | "context" | null => (owner ? "owner" : bound.refused() ? "context" : null),
	}
}

function useCollect(view: ExitView) {
	const { source, live, collecting, refresh } = useApp()
	const key = exitKey(view)
	const collect = async (from: CollectFrom) => {
		// A retry that ends in anything but a payout must not hide an earlier collect that may still land.
		const pending = pendingOf(collecting.failure(key))
		const on = collectHandoff(live, from)
		await collecting.run(key, async () => {
			try {
				await source.exits.settle(view.ticket, { sender: from.sender, demo: from.demo }, { handoff: on.handoff })
				return undefined
			} catch (err) {
				const f = failureOf(err, on.refused())
				const earlier = pending.filter((h) => h !== f.txHash)
				return earlier.length > 0 ? { ...f, earlier } : f
			} finally {
				refresh()
			}
		})
	}
	const failed = collecting.failure(key)
	const state: Collect = collecting.has(key) ? { kind: "collecting" } : failed ? { kind: "failed", ...failed } : { kind: "idle" }
	return { state, collect, earlier: pendingOf(failed) }
}

const REFRESH_FIRST =
	"Refresh before collecting again: an exit pays out once, so a second collect fails but still costs gas, and sent from another account it also shows that account next to the payee in public."

/** Where the page's sentence for a code speaks of a bridge note, a collect says what it means for an exit. */
const COLLECT_MESSAGES: Partial<Record<UiCode, string>> = {
	UNCERTAIN: `This page could not confirm whether your collect went out. ${REFRESH_FIRST}`,
	UNKNOWN: `Something went wrong while collecting, and the collect may have gone out. ${REFRESH_FIRST}`,
	REVERTED:
		"The collect reverted on Ethereum and paid nothing. Refresh: if another payer collected this exit first, it shows as Collected.",
	SENDER_IS_OWNER: "Your pool owner signed in with the sending account before the collect went out, so nothing was sent.",
}

/** Outcomes where the collect may be on Ethereum, as is any other one that names a transaction but a revert. */
const COLLECT_UNCONFIRMED: ReadonlySet<UiCode> = new Set(["UNCERTAIN", "UNKNOWN"])

const unconfirmed = (f: Failed): boolean => f.code !== "REVERTED" && (COLLECT_UNCONFIRMED.has(f.code) || f.txHash !== undefined)

/** Every collect transaction that may still pay the exit out, oldest first: the earlier ones', then this failure's own. */
const pendingOf = (f: Failed | undefined): readonly Hash[] =>
	f === undefined ? [] : [...new Set([...(f.earlier ?? []), ...(unconfirmed(f) && f.txHash ? [f.txHash] : [])])]

const DEMO_COLLECT_NOTE = "Collecting sends one Ethereum transaction from the local demo's dev account, no wallet."

function CollectFailed({ failed }: { failed: Failed }) {
	return (
		<Callout tone="bad" title={unconfirmed(failed) || failed.earlier ? "Not confirmed" : "Not collected"} role="alert">
			{COLLECT_MESSAGES[failed.code] ?? messageOf(failed.code)}
			{failed.txHash ? (
				<span className="mt-1 block font-mono" title={failed.txHash}>
					Transaction {shortHex(failed.txHash)}
				</span>
			) : null}
			{failed.earlier ? (
				<span className="mt-1 block">
					{failed.earlier.length === 1 ? "An earlier collect, transaction" : "Earlier collects, transactions"}{" "}
					<TxHashes hashes={failed.earlier} />, may still pay this exit out. {REFRESH_FIRST}
				</span>
			) : null}
		</Callout>
	)
}

function ReadExit({ view }: { view: ExitView }) {
	const { source, live } = useApp()
	const { state, collect, earlier } = useCollect(view)
	const [reviewing, setReviewing] = useState(false)
	const s = STATUS[view.status]
	const fromDemo = useLive(live).demo && source.l1.demo !== undefined
	const note = view.status === "ready" && fromDemo ? DEMO_COLLECT_NOTE : s.note
	const collecting = view.status === "ready" && state.kind === "collecting"
	return (
		<ExitItem body={view.ticket} rowKey={exitKey(view)} status={view.status} badge={<StateBadge tone={s.tone}>{s.text}</StateBadge>}>
			{collecting ? (
				<Callout tone="wait" busy role="status" title="Collecting on Ethereum">
					This row updates once it is mined.
				</Callout>
			) : (
				<>
					<p className="text-xs text-ink-3">{note}</p>
					{view.status === "ready" ? (
						<ActionButton variant="primary" onClick={() => setReviewing(true)}>
							Collect on Ethereum
						</ActionButton>
					) : null}
				</>
			)}
			{reviewing && view.status === "ready" ? (
				<CollectReview
					view={view}
					earlier={earlier}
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

/** Exits are read from the chain for each payee: the pool owner, the selected account and any payee used or looked up here. */
export function ExitsScreen() {
	const { source, live, payees, addPayee } = useApp()
	const { owner, account } = useLive(live)
	const all = [...new Set([owner, account, ...payees].filter((p): p is Address => p !== null))]
	const exits = useExits(source, all)
	const client = useQueryClient()
	return (
		<Panel
			data-testid="exits-screen"
			title="Exits"
			subtitle="Leaving to Ethereum takes two steps: the exit on Aztec, then collecting it on Ethereum."
		>
			<div className="grid gap-3">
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
					<EmptyState title="No exits yet">Exits you start from a label or your public balance show here.</EmptyState>
				) : null}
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
