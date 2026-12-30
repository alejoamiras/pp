/**
 * The fixture token and hub on Aztec. The views page by `start` and their answers go through the same
 * parsers a wallet's would; the sends apply the contracts' rules the screens depend on: a checked spend
 * needs an ACTIVE label, a spend takes at most 8 notes, and a ragequit only an exact chunk.
 */
import type { Address, Hex } from "viem"
import type { AztecAddress } from "../stack-types"
import { assertOneTx, assertSpendable, inPairs, MAX_EXIT_LABELS_PER_TX, MAX_NOTES_PER_BURN, ragequitChunks } from "../chunks"
import { BridgeFailure, ProviderError } from "../errors"
import { BALANCES_PAGE, NOTES_PAGE, type PagesRead, readAllPages } from "../paging"
import { isAztecPoint, parseBalanceRow, parsePayee, parseU128 } from "../parse"
import type { AztecPort, AztecReceipt, AztecSendHooks, LabelBalance, ReceiptPort, Sent } from "../ports"
import { fixtureLabelState } from "./allow-list"
import { checkedBatch, type LabelSend } from "../send-plan"
import { type FixtureOp, readGate } from "./faults"
import { type AztecNote, L1_BLOCK_SECONDS, L1_BLOCKS_PER_AZTEC_BLOCK, type WorldState } from "./seed"
import type { World } from "./world"

const desc = (a: AztecNote, b: AztecNote) => (a.value > b.value ? -1 : a.value < b.value ? 1 : 0)
const inLabel = (notes: readonly AztecNote[], owner: AztecAddress, label: bigint) =>
	notes.filter((n) => n.owner === owner && n.label === label)
const ofLabel = (w: World, owner: AztecAddress, label: bigint) => inLabel(w.s.aztecNotes, owner, label)
/** As the wallet lists them, as the stack port reads them before a spend. */
const noteValues = (w: World, owner: AztecAddress, label: bigint) => ofLabel(w, owner, label).map((n) => n.value)

/** `private_balances_by_label` over `notes`: raw `(label, balance)` pairs, as a wallet answers. */
function balancesView(notes: readonly AztecNote[], owner: AztecAddress, start: number): unknown[][] {
	const totals = new Map<bigint, [bigint, bigint]>()
	for (const n of notes) {
		if (n.owner !== owner) continue
		const t = totals.get(n.label) ?? [n.label, 0n]
		t[1] += n.value
		totals.set(n.label, t)
	}
	return [...totals.values()].slice(start, start + BALANCES_PAGE)
}

/** `private_notes_by_label` over `notes`: note values, largest first. */
function notesView(notes: readonly AztecNote[], owner: AztecAddress, label: bigint, start: number): unknown[] {
	return inLabel(notes, owner, label)
		.sort(desc)
		.map((n) => n.value)
		.slice(start, start + NOTES_PAGE)
}

type Included = { status: "success" } | { status: "reverted"; block: number; blockHash: Hex } | { status: "dropped" }

/** Each world's sends by hash, as its node would answer for them; a dropped one is never included. */
const included = new WeakMap<World, Map<string, Included>>()

/** The fixture's stand-in for a block's hash: its number, so the world can answer for the block by hash. */
const blockHashOf = (block: number): Hex => `0x${block.toString(16).padStart(64, "0")}`

/** The fixture's rollup slot: one Aztec block. */
const FIXTURE_SLOT_SECONDS = L1_BLOCKS_PER_AZTEC_BLOCK * Number(L1_BLOCK_SECONDS)

function record(w: World, sent: Sent): Sent {
	const m = included.get(w) ?? new Map<string, Included>()
	included.set(w, m)
	if (sent.status === "success" || sent.status === "dropped") m.set(sent.txHash, { status: sent.status })
	if (sent.status === "reverted" && sent.blockHash)
		m.set(sent.txHash, { status: "reverted", block: sent.block, blockHash: sent.blockHash })
	return sent
}

/** A send reverted in the world's current block, with that block's hash. */
function reverted(w: World, txHash: Hex, reason: string): Sent {
	const block = w.aztecBlock()
	return record(w, { txHash, status: "reverted", block, blockHash: blockHashOf(block), reason })
}

/** One wallet send: an armed fault answers like the wallet or the chain would; `effect` returns a revert reason or applies. */
function send(w: World, op: FixtureOp, on: AztecSendHooks, effect: (txHash: `0x${string}`) => string | null): Sent | Promise<never> {
	// A hang is a wallet that holds the request after the handoff and never answers.
	if (w.takeHang(op)) return never()
	const fault = w.takeFault(op)
	if (fault === "REJECTED") throw new ProviderError(4001, "Transaction rejected by user")
	const txHash = w.nextHex(32)
	w.update((s) => void s.sent.aztec++)
	on.sent?.()
	if (fault === "PENDING") return never()
	if (fault === "DROPPED") return record(w, { txHash, status: "dropped" })
	if (fault === "UNCONFIRMED") return { txHash, status: "unconfirmed" }
	if (fault === "REVERTED") return reverted(w, txHash, `${op}: reverted`)
	const reason = effect(txHash)
	return reason === null ? record(w, { txHash, status: "success" }) : reverted(w, txHash, reason)
}

/** The node's read of a send this world made; any other hash is not included. */
export function fixtureReceipts(w: World): ReceiptPort {
	const aztec = async (txHash: Hex): Promise<AztecReceipt> => {
		const r = included.get(w)?.get(txHash)
		if (r?.status !== "reverted") return r ?? { status: "pending" }
		return { ...r, final: r.block <= (await w.clock.aztecFinalized()) }
	}
	return {
		aztec,
		async aztecRevertView(txHash, blockHash) {
			const block = blockHash === undefined ? null : Number(BigInt(blockHash))
			return {
				receipt: await aztec(txHash),
				blockTime: block !== null && block <= w.aztecBlock() ? w.aztecTimeAt(block) : null,
				checkpointed: w.aztecTime(),
				slotSeconds: FIXTURE_SLOT_SECONDS,
			}
		},
	}
}

/** The largest notes of one label until `amount`, at most 8, and the change; or a revert reason. Changes nothing. */
function pick(w: World, owner: AztecAddress, label: bigint, amount: bigint): { gone: Set<AztecNote>; change: bigint } | string {
	const picked = ofLabel(w, owner, label).sort(desc).slice(0, MAX_NOTES_PER_BURN)
	let sum = 0n
	let used = 0
	for (const n of picked) {
		if (sum >= amount) break
		sum += n.value
		used++
	}
	if (sum < amount) return "balance too low within 8 notes"
	return { gone: new Set(picked.slice(0, used)), change: sum - amount }
}

function spend(w: World, owner: AztecAddress, label: bigint, amount: bigint): bigint | string {
	const picked = pick(w, owner, label, amount)
	if (typeof picked === "string") return picked
	w.update((s) => {
		s.aztecNotes = s.aztecNotes.filter((n) => !picked.gone.has(n))
	})
	return picked.change
}

/**
 * One transaction of checked spends, one part per label: any label that fails reverts it whole, as the chain
 * would, so nothing applies; otherwise each part's change stays with `from` and `credit` lands it.
 */
function batchSpend(
	w: World,
	from: AztecAddress,
	sends: readonly LabelSend[],
	credit: (s: WorldState, send: LabelSend, i: number) => void,
) {
	return () => {
		const picks: { send: LabelSend; gone: Set<AztecNote>; change: bigint }[] = []
		for (const send of sends) {
			const state = fixtureLabelState(w, send.label)
			if (state !== "ACTIVE") return `label check failed: ${state}`
			const picked = pick(w, from, send.label, send.amount)
			if (typeof picked === "string") return picked
			picks.push({ send, ...picked })
		}
		w.update((s) => {
			const gone = new Set(picks.flatMap((p) => [...p.gone]))
			s.aztecNotes = s.aztecNotes.filter((n) => !gone.has(n))
			for (const [i, { send, change }] of picks.entries()) {
				if (change > 0n) s.aztecNotes.push({ owner: from, label: send.label, value: change })
				credit(s, send, i)
			}
		})
		return null
	}
}

function checkedSpend(w: World, from: AztecAddress, label: bigint, amount: bigint, credit: (change: bigint) => void) {
	return () => {
		const state = fixtureLabelState(w, label)
		if (state !== "ACTIVE") return `label check failed: ${state}`
		const change = spend(w, from, label, amount)
		if (typeof change === "string") return change
		w.update((s) => {
			if (change > 0n) s.aztecNotes.push({ owner: from, label, value: change })
			credit(change)
		})
		return null
	}
}

/** The stack port's allow-list check before its handoff; the token's own check at inclusion stays in `checkedSpend`. */
function assertListed(w: World, label: bigint): void {
	const state = fixtureLabelState(w, label)
	if (state === "ABSENT") throw new BridgeFailure("LABEL_ABSENT")
	if (state === "STALE_ROOT") throw new BridgeFailure("LIST_STALE")
}

type ExitFields = { kind: "ragequit" | "public"; payee: Address; amount: bigint; label: bigint }

/** A ticket from message `index` of transaction `l2TxHash`. */
function pushExit(w: World, s: WorldState, a: ExitFields, l2TxHash: `0x${string}`, index: number): void {
	s.exits.push({ deployment: w.deployment.id, l2TxHash, messageIndexInTx: index, ...a, readyAtAztecBlock: w.aztecBlock() + 2 })
}

function addExit(w: World, a: ExitFields): void {
	const l2TxHash = w.nextHex(32)
	w.update((s) => pushExit(w, s, a, l2TxHash, 0))
}

function checkPayee(w: World, payee: Address): void {
	if (!parsePayee(payee, w.deployment.portal).ok) throw new BridgeFailure("PAYEE_INVALID")
}

const never = () => new Promise<never>(() => {})

/** The stack port's pre-handoff refusals, then one transaction that applies every part or none. */
async function transferBatch(w: World, from: AztecAddress, { to, sends }: Parameters<AztecPort["transferBatch"]>[1], on: AztecSendHooks) {
	const rows = checkedBatch(sends)
	if (!isAztecPoint(to)) throw new BridgeFailure("RECIPIENT_INVALID")
	for (const s of rows) assertListed(w, s.label)
	assertOneTx(rows.map((s) => ({ notes: noteValues(w, from, s.label), amount: s.amount })))
	on.handoff()
	return send(
		w,
		"transferPrivate",
		on,
		batchSpend(w, from, rows, (s, { label, amount }) => s.aztecNotes.push({ owner: to, label, value: amount })),
	)
}

/** Each exit call's ticket, by the index of its first part: its parts' total and its message's index. */
function callTickets(rows: readonly LabelSend[]): Map<number, { amount: bigint; index: number }> {
	const tickets = new Map<number, { amount: bigint; index: number }>()
	let first = 0
	for (const [index, call] of inPairs(rows).entries()) {
		tickets.set(first, { amount: call.reduce((sum, r) => sum + r.amount, 0n), index })
		first += call.length
	}
	return tickets
}

/**
 * As `transferBatch`, in the calls `inPairs` groups, as the stack port sends them: each call's ticket, for its parts'
 * total, lands with the rest or none does.
 */
async function exitPrivateBatch(
	w: World,
	from: AztecAddress,
	{ payee, sends }: Parameters<AztecPort["exitPrivateBatch"]>[1],
	on: AztecSendHooks,
) {
	const rows = checkedBatch(sends, MAX_EXIT_LABELS_PER_TX)
	checkPayee(w, payee)
	for (const s of rows) assertListed(w, s.label)
	for (const s of rows) assertSpendable(noteValues(w, from, s.label), s.amount)
	const tickets = callTickets(rows)
	on.handoff()
	return send(w, "exitPrivate", on, (txHash) =>
		batchSpend(w, from, rows, (s, _, i) => {
			const ticket = tickets.get(i)
			if (ticket) pushExit(w, s, { kind: "public", payee, amount: ticket.amount, label: 0n }, txHash, ticket.index)
		})(),
	)
}

/** The rows of `notes()` by label, through the parser a wallet's answer goes through. */
async function labelRows(notes: () => readonly AztecNote[], owner: AztecAddress, read?: PagesRead) {
	const { items, complete } = await readAllPages(async (start) => balancesView(notes(), owner, start), BALANCES_PAGE, read)
	return { rows: items.map(parseBalanceRow).filter((b): b is LabelBalance => b !== null), complete }
}

async function labelValues(notes: () => readonly AztecNote[], owner: AztecAddress, label: bigint) {
	const { items } = await readAllPages(async (start) => notesView(notes(), owner, label, start), NOTES_PAGE)
	return items.map(parseU128).filter((v): v is bigint => v !== null)
}

export function fixtureAztec(w: World): AztecPort {
	return {
		async balancesByLabel(owner, read) {
			await readGate(w, "balancesByLabel")
			return labelRows(() => w.s.aztecNotes, owner, read)
		},
		async notesByLabel(owner, label) {
			await readGate(w, "notesByLabel")
			return labelValues(() => w.s.aztecNotes, owner, label)
		},
		async transferPrivate(from, { to, amount, label }, on) {
			// The wallet refuses an address that cannot receive notes before it proves anything.
			if (!isAztecPoint(to)) throw new BridgeFailure("RECIPIENT_INVALID")
			assertListed(w, label)
			assertSpendable(noteValues(w, from, label), amount)
			on.handoff()
			return send(
				w,
				"transferPrivate",
				on,
				checkedSpend(w, from, label, amount, () => w.s.aztecNotes.push({ owner: to, label, value: amount })),
			)
		},
		transferBatch: (from, a, on) => transferBatch(w, from, a, on),
		async ragequit(from, { payee, label, amount }, on) {
			checkPayee(w, payee)
			const values = ofLabel(w, from, label).map((n) => n.value)
			if (ragequitChunks(values, amount).length !== 1) throw new BridgeFailure("NO_EXACT_CHUNKS")
			on.handoff()
			return send(w, "ragequit", on, () => {
				const change = spend(w, from, label, amount)
				if (typeof change === "string") return change
				addExit(w, { kind: "ragequit", payee, amount, label })
				return null
			})
		},
		exitPrivateBatch: (from, a, on) => exitPrivateBatch(w, from, a, on),
		async exitPrivate(from, { payee, amount, label }, on) {
			checkPayee(w, payee)
			assertListed(w, label)
			assertSpendable(noteValues(w, from, label), amount)
			on.handoff()
			return send(
				w,
				"exitPrivate",
				on,
				checkedSpend(w, from, label, amount, () => addExit(w, { kind: "public", payee, amount, label: 0n })),
			)
		},
	}
}
