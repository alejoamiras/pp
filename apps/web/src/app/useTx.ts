import { type Query, type QueryClient, useQueryClient } from "@tanstack/react-query"
import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from "react"
import type { Hex } from "viem"
import type { AztecAddress } from "../data/stack-types"
import { isWalletRefusal, NothingSent, type UiCode } from "../data/errors"
import type { Activity, BalanceRead, Change, Stage } from "../data/pending"
import type { AztecReceipt, Sent } from "../data/ports"
import { busyCode, type SendLock } from "../data/send-lock"
import type { DataSource } from "../data/source"
import {
	beforeHandoffOutcome,
	DELIVERS,
	isFinal,
	PUBLIC_STEP,
	REVERT_WAITS_FINALITY,
	sentOutcome,
	type TxAction,
	type TxOutcome,
} from "../data/tx"
import { useAztecFinalized } from "./queries"

/**
 * A send from one account that may still land: `txHash` is what a Refresh reads, absent when the wallet's send
 * threw. It keeps its amount and recipient, so a Refresh that reads it included shows and lands it as `run` would.
 * In memory only.
 */
type Unsettled = { action: TxAction; txHash?: Hex; amount: bigint; recipient?: AztecAddress; era: number }

/** Whether `sent` may still land on Aztec, and so must hold its account: a reverted answer for a send with no public step is none. */
const mayLand = (action: TxAction, sent: Sent): boolean =>
	sent.status === "unconfirmed" || sent.status === "dropped" || (sent.status === "reverted" && !PUBLIC_STEP[action])

const unsettled = (action: TxAction, o: RunOptions, era: number, txHash?: Hex): Unsettled => ({
	action,
	amount: o.amount,
	era,
	...(txHash ? { txHash } : {}),
	...(o.recipient ? { recipient: o.recipient } : {}),
})

const heldCode = (u: Unsettled | undefined): UiCode | null => (u ? (u.txHash ? "TX_UNSETTLED" : "TX_UNSETTLED_NO_HASH") : null)

/** A wallet that never answers a read must not hold every send: past this, the pending change is dropped unread. */
export const READ_WAIT_MS = 30_000

/** Which of `from`'s balance reads `q` is, if any. */
function balanceRead(q: Query, from: AztecAddress): BalanceRead | null {
	const [scope, account, kind] = q.queryKey
	return scope === "aztec" && account === from && (kind === "balances" || kind === "public") ? kind : null
}

/** What the page shows of a send besides its stage: the user stopped it, or one of its balances was read. */
interface Marks {
	stopped(): void
	read(r: BalanceRead): void
}

/**
 * Follows one send from its click until `end`: the user's stop, and `from`'s balance reads. A read
 * already carries the send once it lands with data changed since the click (a poll can see the send
 * before its receipt does; structural sharing keeps an unchanged read's data reference), or once a read
 * started after the send landed lands at all.
 */
function watchSend(client: QueryClient, from: AztecAddress, signal: AbortSignal | undefined, mark: Marks) {
	const cache = client.getQueryCache()
	const ours = (q: Query) => balanceRead(q, from) !== null
	const base = new Map(cache.findAll({ predicate: ours }).map((q) => [q, q.state.data]))
	const marked = new Set<BalanceRead>()
	const after = new Set<Query>()
	const landed = new Set<Query>()
	let wake = () => {}
	const unsubscribe = cache.subscribe((e) => {
		const read = balanceRead(e.query, from)
		if (read === null) return
		if (e.type === "updated" && e.action.type === "success") {
			if (after.has(e.query)) landed.add(e.query)
			if ((after.has(e.query) || e.query.state.data !== base.get(e.query)) && !marked.has(read)) {
				marked.add(read)
				mark.read(read)
			}
		}
		wake()
	})
	signal?.addEventListener("abort", mark.stopped)
	return {
		/**
		 * Once the send landed: drops the reads started before it, refreshes, and waits at most
		 * `READ_WAIT_MS` for the reads the refresh started. True only when every one landed: a read that
		 * failed, waits offline, was removed or never started leaves the balances unconfirmed.
		 */
		async settle(timer: DataSource["timer"], refresh: () => void): Promise<boolean> {
			await client.cancelQueries({ predicate: ours })
			refresh()
			const reads = cache.findAll({ predicate: ours, fetchStatus: "fetching" })
			for (const q of reads) after.add(q)
			if (reads.length === 0) return false
			const open = (q: Query) => !landed.has(q) && q.state.fetchStatus === "fetching" && cache.get(q.queryHash) === q
			const stop = new AbortController()
			const settled = new Promise<void>((resolve) => {
				wake = () => {
					if (!reads.some(open)) resolve()
				}
				wake()
			})
			await Promise.race([settled, timer.sleep(READ_WAIT_MS, stop.signal)])
			stop.abort()
			return reads.every((q) => landed.has(q))
		},
		end() {
			unsubscribe()
			signal?.removeEventListener("abort", mark.stopped)
		},
	}
}

/** The send in flight as the page shows it, with the updates its run makes; each a no-op once it ended. */
function useActivity() {
	const [activity, setActivity] = useState<Activity | null>(null)
	const update = useMemo<Marks & { stage(stage: Stage, onStage?: (s: Stage) => void): void }>(
		() => ({
			stage: (stage: Stage, onStage?: (s: Stage) => void) => {
				setActivity((a) => a && { ...a, stage })
				onStage?.(stage)
			},
			stopped: () => setActivity((a) => (a?.stage === "preparing" ? { ...a, stopped: true } : a)),
			read: (r: BalanceRead) => setActivity((a) => a && { ...a, read: [...(a.read ?? []), r] }),
		}),
		[],
	)
	return [activity, setActivity, update] as const
}

/** A landed send says whether the page has read its balances since, so no copy claims a change the screen does not show. */
export type RunOutcome = Exclude<TxOutcome, { ok: true }> | { ok: true; read: boolean }

export interface RunOptions {
	recipient?: AztecAddress
	/** What the send moves, for the page's status line. */
	amount: bigint
	/** The balances it moves, shown as pending until they are read after it lands. */
	changes: readonly Change[]
	onStage?(stage: Stage): void
	/** Aborted when the user stops the attempt: before the handoff, its pending change is dropped at once. */
	signal?: AbortSignal
}

export interface SendHooks {
	/** The wallet holds the request. */
	handedOff(): void
	/** The wallet returned a hash: the transaction is proved and sent. */
	sent(): void
}

/**
 * Why a send from an account waits apart from the lock: one from it that may still land (`heldBy`, read
 * now; `holds`, as rendered), or the finality wait after a revert.
 */
function useWaits(source: DataSource) {
	// Also kept in a ref: the send lock frees before the next render, and a guard read in between must
	// already count the revert.
	const revert = useRef<number | null>(null)
	const [revertBlock, setRevertBlock] = useState<number | null>(null)
	const held = useRef(new Map<AztecAddress, Unsettled>())
	const [holds, setHolds] = useState<ReadonlyMap<AztecAddress, Unsettled>>(() => new Map())
	const finalized = useAztecFinalized(source, revertBlock !== null).data

	const hold = useCallback((from: AztecAddress, u: Unsettled | null) => {
		if (u === null) held.current.delete(from)
		else held.current.set(from, u)
		setHolds(new Map(held.current))
	}, [])

	const reverted = useCallback((action: TxAction, block: number) => {
		if (!REVERT_WAITS_FINALITY.has(action)) return
		revert.current = Math.max(revert.current ?? 0, block)
		setRevertBlock(revert.current)
	}, [])

	const waiting = useCallback(() => revert.current !== null && !isFinal(revert.current, finalized), [finalized])

	const closed = useCallback(
		(action: TxAction, u: Unsettled | undefined): UiCode | null =>
			heldCode(u) ?? (DELIVERS.has(action) && waiting() ? "WAIT_FINALITY" : null),
		[waiting],
	)

	const heldBy = useCallback((from: AztecAddress) => held.current.get(from), [])
	const heldNow = useCallback(() => [...held.current], [])
	return { holds, hold, reverted, closed, heldBy, heldNow, waiting }
}

type Watch = ReturnType<typeof watchSend>
type ActivitySlot = ReturnType<typeof useActivity>

/**
 * How a send that landed ends, whether it answered so at once or a Refresh read it included later: its
 * recipient becomes known, and it shows as included while its account's balances are read again under the lock.
 */
function useLanding(source: DataSource, refresh: () => void, setActivity: ActivitySlot[1], update: ActivitySlot[2]) {
	const client = useQueryClient()
	// A first contact's handshake is per sender and recipient, so a pair is known once a send between them landed.
	const [known, setKnown] = useState<ReadonlySet<string>>(() => new Set())
	// Bumped by `forgetRecipients`: a send begun before it lands without making its pair known again.
	const era = useRef(0)
	const eraNow = useCallback(() => era.current, [])

	/** Shows `a` and runs `body` with a watch over its account's reads, under the lock `release` frees; then frees both. */
	const shown = useCallback(
		async <T>(a: Activity, release: () => void, signal: AbortSignal | undefined, body: (w: Watch) => Promise<T>): Promise<T> => {
			let watch: Watch | undefined
			try {
				setActivity(a)
				watch = watchSend(client, a.from, signal, update)
				return await body(watch)
			} finally {
				watch?.end()
				release()
				setActivity(null)
			}
		},
		[client, setActivity, update],
	)

	/** Marks `recipient` known, for a send begun in era `since`, and reads `from`'s balances again; true when every read landed. */
	const landed = useCallback(
		(from: AztecAddress, recipient: AztecAddress | undefined, since: number, watch: Watch): Promise<boolean> => {
			if (recipient && since === era.current) setKnown((k) => new Set(k).add(`${from}:${recipient}`))
			return watch.settle(source.timer, refresh)
		},
		[source, refresh],
	)

	const isNewRecipient = useCallback((from: AztecAddress, to: AztecAddress) => !known.has(`${from}:${to}`), [known])
	/** Drops the pairs known from landed sends, which say whom each account paid. */
	const forgetRecipients = useCallback(() => {
		era.current++
		setKnown(new Set())
	}, [])
	return { shown, landed, isNewRecipient, forgetRecipients, eraNow }
}

/** What a Refresh does with a held send, given its receipt read: keep it, release it after a revert, or land it. */
function refreshVerdict(u: Unsettled, r: AztecReceipt | null): "keep" | "release" | "land" {
	if (r === null || r.status === "pending") return "keep"
	if (r.status === "reverted") return PUBLIC_STEP[u.action] ? "release" : "keep"
	return "land"
}

/**
 * For the user's Refresh only: reads each held send's receipt and acts on it as it returns, so a read that
 * never returns holds back no other. One reverted with a public step is released. One read included lands
 * as a send that answered so, in turn with the others this Refresh reads included, as the page shows one
 * send at a time; one whose turn finds the lock taken stays for the next Refresh.
 */
function useCheck(source: DataSource, lock: SendLock, w: ReturnType<typeof useWaits>, l: ReturnType<typeof useLanding>) {
	const { heldNow, heldBy, hold, reverted } = w
	const { shown, landed } = l
	const land = useCallback(
		(from: AztecAddress, u: Unsettled): Promise<boolean> | undefined => {
			// No await from here to the hold's deletion: another Refresh or a send cannot act on this hold meanwhile.
			if (heldBy(from) !== u) return
			const release = lock.take("send")
			if (release === null) return
			hold(from, null)
			// No pending change: the balances on screen may already carry the send, read since it was held.
			const a: Activity = { action: u.action, from, amount: u.amount, changes: [], stage: "included" }
			return shown(a, release, undefined, (watch) => landed(from, u.recipient, u.era, watch))
		},
		[lock, heldBy, hold, shown, landed],
	)
	return useCallback(async () => {
		let turn: Promise<unknown> = Promise.resolve()
		await Promise.all(
			heldNow().map(async ([from, u]) => {
				const r = u.txHash ? await source.receipts.aztec(u.txHash).catch(() => null) : null
				if (refreshVerdict(u, r) === "keep" || heldBy(from) !== u) return
				if (r?.status === "reverted") {
					reverted(u.action, r.block)
					hold(from, null)
					return
				}
				// The queue goes on past a landing that failed, which still fails this Refresh.
				const mine = turn.then(() => land(from, u))
				turn = mine.catch(() => {})
				await mine
			}),
		)
	}, [source, heldNow, heldBy, hold, reverted, land])
}

/**
 * One Aztec send at a time from this page: token sends and the bridge's claims take one `SendLock`, so
 * a first send to a new recipient always goes alone and no send is proved while another is out. After
 * a shield, an unshield or a private exit reverts, no delivering send, claims included, until the node's
 * finalized block reaches the block it reverted in. A failed read of the finalized block keeps the wait.
 *
 * A send that may still land holds its account: no send from it until a Refresh the user makes reads
 * that transaction included, or reverted when it has a public step. A pending receipt or a failed read keeps the hold, and one
 * with no hash holds until the page reloads. Held in memory only, and never released by a timer. A held send read
 * included lands as one that answered so at once.
 *
 * A send that lands keeps the lock until the page has read its account's balances again, and each
 * balance shows its change as pending until its own read lands: never settled before, never twice.
 */
export function useTx(source: DataSource, refresh: () => void, lock: SendLock) {
	const holder = useSyncExternalStore(lock.subscribe, lock.holder)
	const [activity, setActivity, update] = useActivity()
	const waits = useWaits(source)
	const { holds, hold, reverted, closed, heldBy, waiting } = waits
	const landing = useLanding(source, refresh, setActivity, update)
	const { shown, landed, isNewRecipient, forgetRecipients, eraNow } = landing
	const check = useCheck(source, lock, waits, landing)

	const blocked = useCallback(
		(action: TxAction, from: AztecAddress | null): UiCode | null =>
			activity !== null
				? "TX_BUSY"
				: holder !== null
					? busyCode(holder)
					: closed(action, from === null ? undefined : holds.get(from)),
		[activity, holder, holds, closed],
	)

	/**
	 * Why a claim into `recipient` waits, read now: a claim is a delivering send from that account, so it
	 * waits for the lock, for a send from it that may still land, and for the finality wait.
	 */
	const claimBlocked = useCallback(
		(recipient: AztecAddress): UiCode | null => {
			const out = lock.holder()
			if (out !== null) return busyCode(out)
			return heldCode(heldBy(recipient)) ?? (waiting() ? "WAIT_FINALITY" : null)
		},
		[lock, heldBy, waiting],
	)

	const answered = useCallback(
		(action: TxAction, from: AztecAddress, sent: Sent, o: RunOptions, since: number): TxOutcome => {
			if (mayLand(action, sent)) hold(from, unsettled(action, o, since, sent.txHash))
			const outcome = sentOutcome(action, sent)
			if (!outcome.ok && sent.status === "reverted") reverted(action, sent.block)
			return outcome
		},
		[hold, reverted],
	)

	const attempt = useCallback(
		async (
			action: TxAction,
			from: AztecAddress,
			send: (on: SendHooks) => Promise<Sent>,
			o: RunOptions,
			since: number,
		): Promise<TxOutcome> => {
			const stage = (s: Stage) => update.stage(s, o.onStage)
			let handed = false
			try {
				const sent = await send({
					handedOff() {
						handed = true
						stage("wallet")
					},
					sent: () => stage("sent"),
				})
				const outcome = answered(action, from, sent, o, since)
				if (outcome.ok) stage("included")
				return outcome
			} catch (err) {
				// Past the handoff, only a trusted refusal shape is a no, and only what the adapter proved sent
				// nothing reads as before it; anything else may hide a send that went out.
				if (!handed || err instanceof NothingSent) return beforeHandoffOutcome(err instanceof NothingSent ? err.failure : err)
				if (isWalletRefusal(err)) return { ok: false, code: "WALLET_REJECTED" }
				hold(from, unsettled(action, o, since))
				return { ok: false, code: "UNKNOWN" }
			}
		},
		[answered, hold, update],
	)

	/** Resolves once the outcome is known and, for a send that landed, once its account's balances were read again. */
	const run = useCallback(
		async (action: TxAction, from: AztecAddress, send: (on: SendHooks) => Promise<Sent>, o: RunOptions): Promise<RunOutcome> => {
			const out = lock.holder()
			const refused = out !== null ? busyCode(out) : closed(action, heldBy(from))
			const release = refused === null ? lock.take("send") : null
			if (release === null) return { ok: false, code: refused ?? "TX_BUSY" }
			const a: Activity = { action, from, amount: o.amount, changes: o.changes, stage: "preparing" }
			const since = eraNow()
			return shown(a, release, o.signal, async (watch): Promise<RunOutcome> => {
				const outcome = await attempt(action, from, send, o, since)
				if (outcome.ok) return { ok: true, read: await landed(from, o.recipient, since, watch) }
				refresh()
				return outcome
			})
		},
		[refresh, closed, heldBy, attempt, shown, landed, lock, eraNow],
	)

	return { run, blocked, claimBlocked, check, activity, isNewRecipient, forgetRecipients }
}

export type Tx = ReturnType<typeof useTx>
