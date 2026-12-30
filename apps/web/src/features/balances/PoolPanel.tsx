import type { Left } from "@pp/bridge-core/batch"
import { useId } from "react"
import { useApp, usePageMessage, usePageOffers, useSignerVerdict } from "../../app/context"
import { useLive } from "../../app/live"
import { usePool } from "../../app/queries"
import { useBridgeable } from "../../app/useBridgeable"
import { awaitsApproval } from "../../data/bridge-driver"
import { awaitsWallet, type BridgeMachine, claimOut, holdsBridges, showsBridge, verifiedOf } from "../../data/bridge-machine"
import { claimSet, groupBridges } from "../../data/bridge-group"
import type { BridgeRecordView, PoolNoteView } from "../../data/stack-types"
import { isBuildRefusal } from "../../data/capabilities"
import { codeOf, messageOf, pageMessageOf, UNCERTAIN_WORST_CASE } from "../../data/errors"
import { bridgeFinished, IN_FLIGHT_STATE, type NoteRow, poolNotesView, WENT_THROUGH_STATE } from "../../data/model"
import type { Session } from "../../data/ports"
import { GONE, isUnread, type PoolState } from "../../data/reconcile"
import {
	ActionButton,
	Amount,
	Bone,
	Callout,
	EmptyState,
	Facts,
	LabelChip,
	Loading,
	Panel,
	SkeletonRow,
	StateBadge,
	shortHex,
} from "../../ui"
import { BridgeableFigure, senderOf } from "../bridge/BridgeForm"
import { TITLES } from "../bridge/Failure"
import { SignerStop, signerReason } from "../bridge/SignerStop"
import { EthereumSignIn } from "../connect/EthereumSignIn"
import { OwnerTag } from "../connect/OwnerTag"
import { DepositEntry, useDepositDialog, usePageDeposit } from "./DepositDialog"
import { RegistrationGate, useRegisteredHere } from "./Registration"

const BUSY = new Set(["starting", "proving", "sending", "preflight"])

/** A batch's run, or a claim of its notes, is still with a wallet or the prover, though its phase reads idle. */
const batchBusy = (m: BridgeMachine) => m.batch !== null && (m.batch.running || claimOut(m.batch))

/** Why the bridge on screen must not be replaced by another, or `undefined`. */
function useScreenHeld(): string | undefined {
	const { bridge } = useApp()
	if (bridge.subject && awaitsWallet(bridge.machine)) return "Your Ethereum wallet has not answered the bridge in progress yet."
	return undefined
}

/**
 * Why the bridge on screen must not be replaced by another, or `undefined`: a wallet, the prover or the
 * note picking still has it.
 */
function useScreenBusy(): string | undefined {
	const { bridge } = useApp()
	const held = useScreenHeld()
	const m = bridge.machine
	if (bridge.subject && (bridge.picking || BUSY.has(m.phase) || batchBusy(m))) return "Finish the bridge in progress first."
	return held
}

/**
 * Why this note's bridge, or the main one, cannot start, or `undefined`; `unavailable`: the session has no bridge part.
 * For a button that `sends` or claims, the page's verdict on the enclave signer comes first, then a build's refusal of
 * the claim, which no wallet changes; Check again reads only, so neither closes it.
 */
function useBridgeBlock(unavailable = false, sends = true): string | undefined {
	const { connection, refusal } = useApp()
	const page = usePageOffers()
	const busy = useScreenBusy()
	const signer = signerReason(useSignerVerdict().verdict)
	const claim = refusal("claim")
	const built = claim !== null && isBuildRefusal(claim)
	if (sends && signer !== undefined) return signer
	if (sends && built) return pageMessageOf(claim, page)
	if (unavailable) return messageOf("BRIDGE_UNAVAILABLE")
	if (!connection) return messageOf("AZTEC_NOT_CONNECTED")
	if (claim !== null && !built) return "Your Aztec wallet did not allow claiming. Connect again and allow it."
	return busy
}

/**
 * Why no amount puts a note in the main bridge, for its row. A note the pool has not approved, or one
 * with a send in flight, uncertain or under way, already says why on its row, which takes precedence.
 */
function leftOut(why: Left["why"]): string | undefined {
	if (why === "busy") return "Not in the main bridge: another send holds it until it settles."
	if (why === "other-asset") return "Not in the main bridge: it holds another asset."
	return undefined
}

/** The main entry: the figure, and one Bridge to Aztec whose page picks the notes. */
function MainBridge({ pool }: { pool: PoolState }) {
	const { bridge, go } = useApp()
	const say = usePageMessage()
	const block = useBridgeBlock(pool.bridgeUnavailable)
	const figure = useBridgeable()
	// With nothing to bridge, the figure's line says why in place of a zero, and the button points at it.
	const emptyId = useId()
	if (figure.isPending)
		return (
			<div data-testid="bridge-main" className="grid gap-1.5">
				<Bone box className="h-[34px] w-[132px]" />
				<Bone className="h-3 w-56" />
			</div>
		)
	const data = figure.data
	const awaiting = data !== undefined && awaitsApproval(data)
	const empty = awaiting ? AWAITING_APPROVAL : data?.max === 0n ? messageOf("NOTE_NOT_BRIDGEABLE") : undefined
	const failed = figure.isError ? say(codeOf(figure.error) ?? "RPC_FAILED") : undefined
	// The pool, behind, can list a note whose bridge the screen holds verified as free; Submit could pick it again.
	const held = pool.notes.some((n) => !GONE.has(n.status) && bridge.holds(pool.nullifiers.get(n.commitment)))
	const reason = block ?? (held ? HELD_NOTE : undefined) ?? failed ?? empty
	return (
		<div data-testid="bridge-main" className="grid gap-1.5">
			<ActionButton
				variant="primary"
				disabledReason={reason}
				sharedReasonId={awaiting && reason === empty ? emptyId : undefined}
				onClick={() => {
					bridge.openMain()
					go("bridge")
				}}
			>
				Bridge to Aztec
			</ActionButton>
			{data ? (
				<p id={emptyId} className="text-meta text-ink-2">
					{awaiting ? AWAITING_APPROVAL : <BridgeableFigure figure={data} />}
				</p>
			) : null}
		</div>
	)
}

const AWAITING_APPROVAL = "Nothing to bridge yet: a note can be bridged once the pool approves it."
const HELD_NOTE = "A note listed here has a bridge on the bridge screen. Finish it there first."

/** A record whose transaction the RPC holds unmined, or that went through unread: its hash, and no send meanwhile. */
function InFlightNote({ record }: { record: BridgeRecordView }) {
	const code = isUnread(record) ? "MINED_UNREAD" : "IN_FLIGHT"
	return (
		<Callout tone="wait" title={TITLES[code]} role="status">
			<p>{messageOf(code)}</p>
			{record.l1TxHash ? (
				<p className="mt-1 font-mono text-xs break-all" data-testid="pending-tx">
					{record.l1TxHash}
				</p>
			) : null}
		</Callout>
	)
}

/** This page's own send, its wallet request still unanswered (perhaps from before a sign-out): nothing is offered. */
function SendingNote() {
	return (
		<Callout tone="wait" title="Bridge in progress" role="status">
			<p>Your Ethereum wallet has not answered this bridge yet. Nothing more is sent for this note until it does.</p>
		</Callout>
	)
}

/** A note whose bridge the bridge screen holds verified while the pool, behind, reads none for it: that screen follows it. */
function BridgedNote() {
	const { go } = useApp()
	return (
		<Callout tone="wait" title="Bridge in progress" role="status">
			<p>This note's bridge went through, and the bridge screen follows it. Nothing more is sent for this note.</p>
			<div className="mt-2">
				<ActionButton onClick={() => go("bridge")}>Open</ActionButton>
			</div>
		</Callout>
	)
}

/**
 * A record the chain shows nothing for: Check again reads the journal and the chain; Send again sends the
 * record's amount to its recipient with the override, from the account a bridge sends from now, so all three
 * show beside it. While the bridge screen holds the note's bridge verified (`verifiedOf`), the note has bridged,
 * and only Check again shows.
 */
function UncertainNote({ note, record }: { note: PoolNoteView; record: BridgeRecordView }) {
	const { bridge, go, source, live } = useApp()
	const sender = senderOf(useLive(live), source.l1.demo?.address)
	const block = useBridgeBlock()
	// Check again reads only, so the signer's verdict does not close it.
	const reads = useBridgeBlock(false, false)
	const retry = (resend: boolean) => {
		void (resend ? bridge.retry(note, record) : bridge.recheck(note, record))
		go("bridge")
	}
	const bridged = verifiedOf(bridge.machine, record.id) !== null
	return (
		<Callout tone="attn" title={TITLES.UNCERTAIN} role="status">
			<p>{messageOf("UNCERTAIN")}</p>
			<p className="mt-1 font-semibold">{UNCERTAIN_WORST_CASE}</p>
			<div className="mt-2">
				<Facts
					wide
					facts={[
						{
							key: "amount",
							term: "Sends again",
							value: (
								<Amount
									exact
									value={record.amount}
									decimals={source.deployment.decimals}
									symbol={source.deployment.symbol}
								/>
							),
						},
						{ key: "from", term: "Sent from (Ethereum)", value: sender ? shortHex(sender) : "—", mono: true },
						{ key: "to", term: "Into (Aztec)", value: <OwnerTag address={record.recipient} /> },
					]}
				/>
			</div>
			<div className="mt-2 flex flex-wrap gap-2">
				<ActionButton disabledReason={reads} onClick={() => retry(false)}>
					Check again
				</ActionButton>
				{bridged ? null : (
					<ActionButton variant="primary" disabledReason={block} onClick={() => retry(true)}>
						Send again
					</ActionButton>
				)}
			</div>
		</Callout>
	)
}

/** What a note row offers: the first of its bridge's states that applies, else Bridge to Aztec. */
function NoteAction({ row, pool }: { row: NoteRow; pool: PoolState }) {
	const { bridge, go } = useApp()
	const block = useBridgeBlock(pool.bridgeUnavailable)
	const { note } = row
	const inFlight = pool.inFlight.get(note.commitment)
	const uncertain = pool.uncertain.get(note.commitment)
	if (inFlight) return <InFlightNote record={inFlight} />
	if (pool.sending.has(note.commitment)) return <SendingNote />
	if (uncertain) return <UncertainNote note={note} record={uncertain} />
	if (bridge.holds(pool.nullifiers.get(note.commitment))) return <BridgedNote />
	if (row.blocked) return <p className="text-xs text-ink-3">{row.blocked}</p>
	const open = () => {
		bridge.open(note)
		go("bridge")
	}
	return (
		<ActionButton variant="primary" disabledReason={block} onClick={open}>
			Bridge to Aztec
		</ActionButton>
	)
}

function NoteItem({ row, pool, left }: { row: NoteRow; pool: PoolState; left?: string | undefined }) {
	const { source, bridge } = useApp()
	const { note } = row
	const c = note.commitment
	const held = bridge.holds(pool.nullifiers.get(c))
	const said = pool.inFlight.has(c) || pool.sending.has(c) || pool.uncertain.has(c) || held || row.blocked
	return (
		<li
			data-testid="note-row"
			data-commitment={note.commitment.toString()}
			className="grid gap-2 rounded-row border border-edge bg-glass-2 px-3 py-2.5"
		>
			<div className="flex flex-wrap items-center justify-between gap-2.5">
				<LabelChip label={note.label} />
				<Amount value={note.value} decimals={source.deployment.decimals} symbol={source.deployment.symbol} />
			</div>
			<div className="flex flex-wrap items-center gap-2 text-meta text-ink-2">
				<StateBadge tone={row.tone}>{row.text}</StateBadge>
				<span>Pool note</span>
			</div>
			{left && !said ? (
				<p className="text-xs text-ink-3" data-testid="left-out">
					{left}
				</p>
			) : null}
			<NoteAction row={row} pool={pool} />
		</li>
	)
}

const STEP_TEXT: Record<string, string> = {
	submitted: "Sent, not mined yet",
	mined: "Mined; waiting for Aztec",
	claimable: "Ready to claim",
}

/**
 * One record and its own Open: the record on the batch screen goes back to that screen; any other
 * resumes alone, which replaces the screen, so not while a wallet or the prover has it.
 */
function BridgeRecordRow({ record: r, pool }: { record: BridgeRecordView; pool: PoolState }) {
	const { source, bridge, go } = useApp()
	const busy = useScreenBusy()
	const m = bridge.machine
	const onScreen = showsBridge(m, r)
	const open = () => {
		if (!onScreen) bridge.resume(r, pool.noteOf.get(r.id) ?? null)
		go("bridge")
	}
	return (
		<div
			data-testid="bridge-record"
			className="flex flex-wrap items-center justify-between gap-2 rounded-row border border-edge bg-glass-2 px-3 py-2.5"
		>
			<span className="grid">
				<Amount value={r.amount} decimals={source.deployment.decimals} symbol={source.deployment.symbol} qualifier="to Aztec" />
				<span className="text-xs text-ink-3">{STEP_TEXT[r.step as string] ?? "In progress"}</span>
			</span>
			<ActionButton disabledReason={onScreen ? undefined : busy} onClick={open}>
				Open
			</ActionButton>
		</div>
	)
}

/**
 * A grouped record the chain has not shown as a bridge: its state only, as its note's row carries what it allows.
 * `hash`: its note has no row, so this row shows its transaction.
 */
function OpenRecordRow({ record: r, state, hash }: { record: BridgeRecordView; state: string; hash: boolean }) {
	const { source } = useApp()
	return (
		<div data-testid="bridge-record" className="grid rounded-row border border-edge bg-glass-2 px-3 py-2.5">
			<Amount value={r.amount} decimals={source.deployment.decimals} symbol={source.deployment.symbol} qualifier="to Aztec" />
			<span className="text-xs text-ink-3">{state}</span>
			{hash && r.l1TxHash ? <span className="font-mono text-xs break-all">{r.l1TxHash}</span> : null}
		</div>
	)
}

/** An in-flight record's words: one read gone through, unread, has its transaction mined. */
const inFlightState = (r: BridgeRecordView) => (isUnread(r) ? WENT_THROUGH_STATE : IN_FLIGHT_STATE)

/** Hashed records in flight or unconfirmed, by id, with their state's words. */
function openRecords(pool: PoolState): ReadonlyMap<string, { record: BridgeRecordView; state: string }> {
	const hashed = (records: Iterable<BridgeRecordView>, state: (r: BridgeRecordView) => string) =>
		[...records].flatMap((record) => (record.l1TxHash ? [[record.id, { record, state: state(record) }] as const] : []))
	return new Map([
		...hashed(pool.inFlight.values(), inFlightState),
		...hashed(pool.uncertain.values(), () => "Unconfirmed; see its note below"),
		// By id, so one also keyed under a spent note's commitment comes once.
		...hashed(pool.inFlightNoRow, inFlightState),
	])
}

/**
 * The connected account's bridges, two or more, on the batch screen as one batch whose claim chunks
 * carry them together; under the same rule as starting a bridge. Back to that screen while it holds them.
 */
function ClaimTogether({ pool }: { pool: PoolState }) {
	const { bridge, go, aztecAccount } = useApp()
	// `readBack` ignores a click while a claim chunk is out, which a sign-out leaves holding the send.
	const block = useBridgeBlock(pool.bridgeUnavailable) ?? (bridge.claimHeld ? messageOf("CLAIM_BUSY") : undefined)
	const signer = signerReason(useSignerVerdict().verdict)
	const set = claimSet(pool.bridges, pool.noteOf, aztecAccount)
	if (!set) return null
	const onScreen = holdsBridges(
		bridge.machine,
		set.picks.map((p) => p.record),
	)
	return (
		<ActionButton
			variant="primary"
			disabledReason={onScreen ? signer : block}
			onClick={() => {
				if (!onScreen) bridge.readBack(set)
				go("bridge")
			}}
		>
			Claim {set.picks.length} together
		</ActionButton>
	)
}

/** Records whose note the reading shows neither unspent nor spent: never listed as not landed, only read again. */
function NotesNotKnown({ records, onCheck }: { records: readonly BridgeRecordView[]; onCheck(): void }) {
	return records.map((r) => (
		<Callout key={r.id} tone="attn" title="A bridge's note is not known yet" role="status">
			<p>{messageOf("NOTE_UNREAD")}</p>
			<div className="mt-2">
				<ActionButton onClick={onCheck}>Check again</ActionButton>
			</div>
		</Callout>
	))
}

/** Leaving a claimed bridge closes it, so one still open here was claimed while the user was elsewhere. */
const claimedAway = (bridge: ReturnType<typeof useApp>["bridge"]) => bridge.subject !== null && bridgeFinished(bridge.machine)

/** Whether the panel has anything to show beside the note rows: no record of ours may show nowhere. */
const showsBridges = (pool: PoolState, claimed: boolean) =>
	claimed || [pool.bridges, pool.consumed, pool.unknown, pool.inFlightNoRow].some((l) => l.length > 0)

function BridgesInProgress({ pool, onCheck }: { pool: PoolState; onCheck(): void }) {
	const { bridge, go } = useApp()
	const open = openRecords(pool)
	// An open record alone stays on its note's row only; one sharing its transaction joins that group.
	const groups = groupBridges([...pool.bridges, ...[...open.values()].map((o) => o.record)]).filter(
		(g) => g.records.length > 1 || !open.has(g.records[0]?.id ?? ""),
	)
	const grouped = new Set(groups.flatMap((g) => g.records.map((r) => r.id)))
	// Its note has no row to show it on, so it shows here unless its transaction's group already does.
	const alone = pool.inFlightNoRow.filter((r) => !grouped.has(r.id))
	const rowless = new Set(pool.inFlightNoRow.map((r) => r.id))
	const claimed = claimedAway(bridge)
	if (groups.length === 0 && alone.length === 0 && !showsBridges({ ...pool, inFlightNoRow: [] }, claimed)) return null
	const row = (r: BridgeRecordView) => {
		const o = open.get(r.id)
		return o ? (
			<OpenRecordRow key={r.id} record={r} state={o.state} hash={rowless.has(r.id)} />
		) : (
			<BridgeRecordRow key={r.id} record={r} pool={pool} />
		)
	}
	return (
		<div className="grid gap-2">
			<p className="text-cap font-bold tracking-[0.06em] text-ink-3 uppercase">Bridges in progress</p>
			{claimed ? (
				<Callout tone="ok" title="Claimed" role="status">
					<p>The bridge you left is claimed: the funds are on Aztec.</p>
					<div className="mt-2">
						<ActionButton onClick={() => go("bridge")}>Open</ActionButton>
					</div>
				</Callout>
			) : null}
			<ClaimTogether pool={pool} />
			{groups.map((g) =>
				g.records.length === 1 ? (
					row(g.records[0] as BridgeRecordView)
				) : (
					<div
						key={g.l1TxHash}
						data-testid="bridge-group"
						className="grid gap-2 rounded-card border border-dashed border-edge p-2"
					>
						<p className="text-xs text-ink-3">One Ethereum transaction · {g.records.length} notes</p>
						{g.records.map(row)}
					</div>
				),
			)}
			{pool.consumed.map((r) => (
				<Callout key={r.id} tone="bad" title="A bridge did not land">
					{messageOf("CONSUMED_ELSEWHERE")}
				</Callout>
			))}
			{alone.map((r) => (
				<InFlightNote key={r.id} record={r} />
			))}
			<NotesNotKnown records={pool.unknown} onCheck={onCheck} />
		</div>
	)
}

/** The notes by label, each one no amount bridges saying why, by the figure's own reading. */
function NoteList({ rows, pool }: { rows: readonly NoteRow[]; pool: PoolState }) {
	const figure = useBridgeable().data
	const why = new Map(figure ? figure.left.map((l) => [l.note, leftOut(l.why)] as const) : [])
	return (
		<ul className="grid gap-2">
			{rows.map((row) => (
				<NoteItem key={row.note.commitment.toString()} row={row} pool={pool} left={why.get(row.note.commitment)} />
			))}
		</ul>
	)
}

/** What an empty list says: plainly the newcomer case when it is one, an owner this page registered that never held a note. */
function noNotesText(first: boolean, deposits: boolean): string {
	const how = deposits ? "Use Mint and deposit" : "Deposit through the pool app"
	if (first) return `Your account is registered. ${how} to create your first note.`
	return `This app finds no notes for this account in this pool. ${how} to create one.`
}

/** `none`: the pool lists no note at all for the owner, spent and exited ones included. */
function NoNotes({ session, none, onDeposit }: { session: Session; none: boolean; onDeposit(): void }) {
	const registered = useRegisteredHere(session)
	const deposits = usePageDeposit(session) !== undefined
	return (
		<EmptyState title="No notes yet" action={<DepositEntry session={session} onOpen={onDeposit} variant="primary" />}>
			{noNotesText(registered && none, deposits)}
		</EmptyState>
	)
}

function PoolNotes({ session, onDeposit }: { session: Session; onDeposit(): void }) {
	const { connection, bridge } = useApp()
	const pool = usePool(session, connection?.accounts ?? [], bridge)
	const deposits = usePageDeposit(session) !== undefined
	if (pool.isPending)
		return (
			<Loading status="Reading your pool notes…" paused={pool.isPaused}>
				<SkeletonRow>
					<Bone box className="h-[30px] w-36" />
				</SkeletonRow>
			</Loading>
		)
	if (pool.isError)
		return (
			<Callout tone="bad" title="We could not read your pool notes" role="alert">
				<p>Check your connection, then try again.</p>
				<div className="mt-2">
					<ActionButton onClick={() => void pool.refetch()}>Try again</ActionButton>
				</div>
			</Callout>
		)
	const view = poolNotesView(pool.data.notes)
	if (view.rows.length === 0 && view.emptyCount === 0 && !showsBridges(pool.data, claimedAway(bridge)))
		return <NoNotes session={session} none={pool.data.notes.length === 0} onDeposit={onDeposit} />
	return (
		<div className="grid gap-3">
			<BridgesInProgress pool={pool.data} onCheck={() => void pool.refetch()} />
			{view.rows.length > 0 ? <MainBridge pool={pool.data} /> : null}
			{deposits ? (
				<div>
					<DepositEntry session={session} onOpen={onDeposit} />
				</div>
			) : null}
			<p className="text-cap font-bold tracking-[0.06em] text-ink-3 uppercase">Notes by label</p>
			<NoteList rows={view.rows} pool={pool.data} />
			{view.emptyCount > 0 ? (
				<p className="text-xs text-ink-3">
					{view.emptyCount === 1 ? "1 empty note" : `${view.emptyCount} empty notes`} (left by bridging a whole note) not shown.
				</p>
			) : null}
		</div>
	)
}

function PoolTotal({ session }: { session: Session }) {
	const { source, connection, bridge } = useApp()
	const notes = usePool(session, connection?.accounts ?? [], bridge).data?.notes
	if (!notes) return null
	const total = poolNotesView(notes).rows.reduce((sum, r) => sum + r.note.value, 0n)
	return <Amount value={total} decimals={source.deployment.decimals} symbol={source.deployment.symbol} size="total" />
}

function SignedIn({ session }: { session: Session }) {
	const { eth } = useApp()
	const deposit = useDepositDialog(session)
	return (
		<div className="grid gap-3">
			<SignerStop />
			<RegistrationGate session={session}>
				<PoolNotes session={session} onDeposit={deposit.open} />
			</RegistrationGate>
			<div>
				<ActionButton onClick={eth.signOut}>Sign out</ActionButton>
			</div>
			{deposit.dialog}
		</div>
	)
}

export function PoolPanel() {
	const { eth } = useApp()
	const session = eth.status.kind === "in" ? eth.status.session : null
	return (
		<Panel
			data-testid="pool-panel"
			title="Pool (Ethereum)"
			subtitle={session ? shortHex(session.owner) : "Your notes in the pool, by label."}
			aside={session ? <PoolTotal session={session} /> : undefined}
		>
			{session ? <SignedIn session={session} /> : <EthereumSignIn />}
		</Panel>
	)
}
