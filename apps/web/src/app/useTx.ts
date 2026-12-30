import { type Query, type QueryClient, useQueryClient } from "@tanstack/react-query"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import type { Hex } from "viem"
import type { AztecAddress } from "../data/stack-types"
import { isWalletRefusal, NothingSent, type UiCode } from "../data/errors"
import type { Activity, BalanceRead, Change, Stage } from "../data/pending"
import type { AztecReceipt, ReceiptPort, RevertView, Sent } from "../data/ports"
import { busyCode, type SendLock } from "../data/send-lock"
import type { DataSource } from "../data/source"
import {
	beforeHandoffOutcome,
	isFinal,
	PUBLIC_STEP,
	pastDeadline,
	pastExpiry,
	REVERT_HOLDS,
	type RevertHold,
	type RevertVerdict,
	revertVerdict,
	sentOutcome,
	type TxAction,
	type TxOutcome,
} from "../data/tx"
import { ALLOW_LIST_KEY, useAztecFinalized } from "./queries"

/**
 * A send from one account that may still land: `txHash` is what a Refresh reads, absent when the wallet's send
 * threw. It keeps its amount and recipient, so a Refresh that reads it included shows and lands it as `run` would.
 * `expiresAt` is its own deadline, when the page read it. In memory only.
 */
type Unsettled = { action: TxAction; txHash?: Hex; amount: bigint; recipient?: AztecAddress; era: number; expiresAt?: bigint }

/** Whether `sent` may still land on Aztec, and so must hold its account: a reverted answer for a send with no public step is none. */
const mayLand = (action: TxAction, sent: Sent): boolean =>
	sent.status === "unconfirmed" || sent.status === "dropped" || (sent.status === "reverted" && !PUBLIC_STEP[action])

const unsettled = (action: TxAction, o: RunOptions, era: number, txHash?: Hex, expiresAt?: bigint): Unsettled => ({
	action,
	amount: o.amount,
	era,
	...(txHash ? { txHash } : {}),
	...(o.recipient ? { recipient: o.recipient } : {}),
	...(expiresAt === undefined ? {} : { expiresAt }),
})

const heldCode = (u: Unsettled | undefined): UiCode | null => (u ? (u.txHash ? "TX_UNSETTLED" : "TX_UNSETTLED_NO_HASH") : null)

/** A wallet that never answers a read must not hold every send: past this, the pending change is dropped unread. */
export const READ_WAIT_MS = 30_000

const BALANCE_READS: ReadonlySet<unknown> = new Set<BalanceRead>(["balances", "public", "public-notes"])

/** Which of `from`'s balance reads `q` is, if any. */
function balanceRead(q: Query, from: AztecAddress): BalanceRead | null {
	const [scope, account, kind] = q.queryKey
	return scope === "aztec" && account === from && BALANCE_READS.has(kind) ? (kind as BalanceRead) : null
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
	/**
	 * Why the page would now refuse this send, asked right before the handoff: a Refresh can install a wait while
	 * it is prepared, after the click passed the same check. A code here must stop the handoff.
	 */
	refused(): UiCode | null
	/** The wallet holds the request. */
	handedOff(): void
	/** The wallet returned a hash: the transaction is proved and sent. */
	sent(): void
}

/** Where a send reverted: its block, and that block's hash when the node gave it. */
type RevertedAt = { block: number; blockHash?: Hex }

/**
 * A reverted send a wait keeps: `block` is where its receipt last read it reverted, and `u` what landing it takes
 * should a later read find it included. `busy` while its receipt is read or it lands. `rule` says what it closes;
 * a timed one ends by time too once `start`, the timestamp of the block `blockHash` names, is read; `pastSeen`:
 * the last view of it read the deadline past and the send reverted or dropped.
 */
type Revert = {
	readonly from: AztecAddress
	readonly u: Unsettled & { txHash: Hex }
	readonly rule: RevertHold
	block: number
	blockHash?: Hex
	start: bigint | null
	pastSeen: boolean
	busy: boolean
}

/**
 * Why a send from an account waits apart from the lock: one from it that may still land (`heldBy`, read
 * now; `holds`, as rendered), or a wait after a revert, which lasts while any revert is kept.
 */
function useWaits(source: DataSource) {
	// Also kept in a ref: the send lock frees before the next render, and a guard read in between must
	// already count the revert.
	const reverts = useRef(new Map<Hex, Revert>())
	const [kept, setKept] = useState<ReadonlyMap<Hex, Revert>>(() => new Map())
	const held = useRef(new Map<AztecAddress, Unsettled>())
	const [holds, setHolds] = useState<ReadonlyMap<AztecAddress, Unsettled>>(() => new Map())
	const tip = useAztecFinalized(source, kept.size > 0)

	const hold = useCallback((from: AztecAddress, u: Unsettled | null) => {
		if (u === null) held.current.delete(from)
		else held.current.set(from, u)
		setHolds(new Map(held.current))
	}, [])

	const reverted = useCallback((from: AztecAddress, u: Unsettled & { txHash: Hex }, at: RevertedAt) => {
		const rule = REVERT_HOLDS[u.action]
		if (rule === undefined) return
		const { block, blockHash } = at
		reverts.current.set(u.txHash, { from, u, rule, block, blockHash, start: null, pastSeen: false, busy: false })
		setKept(new Map(reverts.current))
	}, [])

	/** Ends the wait for `e`, unless another revert of the same hash replaced it. */
	const release = useCallback((e: Revert) => {
		if (reverts.current.get(e.u.txHash) !== e) return
		reverts.current.delete(e.u.txHash)
		setKept(new Map(reverts.current))
	}, [])

	const keeps = useCallback((e: Revert) => reverts.current.get(e.u.txHash) === e, [])
	const revertsNow = useCallback(() => [...reverts.current.values()], [])

	// A revert the ref has dropped still waits until the render that drops it, so the page never opens early.
	const keptNow = useCallback(() => [...reverts.current.values(), ...kept.values()], [kept])

	/** The code of a kept revert that closes `action` from `from`; an untimed one's first, as no clock ends it. */
	const reverting = useCallback(
		(action: TxAction, from: AztecAddress | null): UiCode | null => {
			const by = keptNow().filter((e) => e.rule.closes[action] !== undefined && (!e.rule.own || e.from === from))
			return (by.find((e) => !e.rule.timed) ?? by[0])?.rule.closes[action] ?? null
		},
		[keptNow],
	)

	const claimsWait = useCallback(() => keptNow().some((e) => e.rule.claims), [keptNow])

	const closed = useCallback(
		(action: TxAction, from: AztecAddress | null, u: Unsettled | undefined): UiCode | null => heldCode(u) ?? reverting(action, from),
		[reverting],
	)

	const heldBy = useCallback((from: AztecAddress) => held.current.get(from), [])
	const heldNow = useCallback(() => [...held.current], [])
	/**
	 * The accounts other than `from` with a send that may still land, as rendered. A payment from `from` is not held by
	 * them, as it may be meant; a review shows them, since switching accounts says nothing of how that send ended.
	 */
	const heldElsewhere = useCallback(
		(from: AztecAddress | null): readonly AztecAddress[] => [...holds.keys()].filter((a) => a !== from),
		[holds],
	)
	return {
		holds,
		heldElsewhere,
		hold,
		reverted,
		closed,
		heldBy,
		heldNow,
		claimsWait,
		reverting,
		kept,
		release,
		keeps,
		revertsNow,
		finalized: tip.data?.block,
		finalizedRead: tip.data?.read,
	}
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
	const { markLanded, markExpired, ...later } = useLandedLater()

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
	// `page`: what the page reads of landings, beside the sends' own state.
	return { shown, landed, eraNow, markLanded, markExpired, page: { isNewRecipient, forgetRecipients, ...later } }
}

/** A send that read reverted and landed later while no open dialog would show it: the page says so until dismissed. */
export interface LandedNotice {
	txHash: Hex
	from: AztecAddress
	action: TxAction
	amount: bigint
	recipient?: AztecAddress
	/** Whether its account's balances were read since it landed. */
	read: boolean
}

/** A held send a Refresh found unknown to the node past its own deadline: it can no longer land, so nothing moved. */
export interface ExpiredNotice {
	txHash: Hex
	from: AztecAddress
	action: TxAction
	amount: bigint
	recipient?: AztecAddress
}

/**
 * Sends landed after another answer, by hash, with whether their balances were read since. A store rather than
 * state: a mark made before the send lock frees reaches the screen no later than the lock's own release does.
 * A dialog that would show a hash's landing watches it, so a revert landed with no watcher becomes a notice.
 */
function useLandedLater() {
	const store = useRef({ map: new Map<Hex, boolean>() as ReadonlyMap<Hex, boolean>, subs: new Set<() => void>() })
	const watched = useRef(new Map<Hex, number>())
	const [notices, setNotices] = useState<readonly LandedNotice[]>([])
	const [expired, setExpired] = useState<readonly ExpiredNotice[]>([])
	const subscribe = useCallback((f: () => void) => {
		store.current.subs.add(f)
		return () => void store.current.subs.delete(f)
	}, [])
	const landedLater = useSyncExternalStore(subscribe, () => store.current.map)
	const landedNow = useCallback((txHash: Hex) => store.current.map.get(txHash), [])
	const markLanded = useCallback((txHash: Hex, read: boolean, revert?: Omit<LandedNotice, "txHash" | "read">) => {
		// A later attempt a wallet answers with a hash already landed is not that landing: its amount is not what moved.
		const first = !store.current.map.has(txHash)
		store.current.map = new Map(store.current.map).set(txHash, read)
		for (const f of store.current.subs) f()
		if (revert && first && !watched.current.has(txHash)) setNotices((n) => [...n, { ...revert, txHash, read }])
	}, [])
	/** Marks `txHash` as one an open dialog would show landed, until the returned call. */
	const watchLanding = useCallback((txHash: Hex) => {
		const w = watched.current
		w.set(txHash, (w.get(txHash) ?? 0) + 1)
		let on = true
		return () => {
			if (!on) return
			on = false
			const n = (w.get(txHash) ?? 1) - 1
			if (n > 0) w.set(txHash, n)
			else w.delete(txHash)
		}
	}, [])
	const markExpired = useCallback((n: ExpiredNotice) => setExpired((e) => (e.some((x) => x.txHash === n.txHash) ? e : [...e, n])), [])
	const dismiss = useCallback((txHash: Hex) => {
		setNotices((n) => n.filter((x) => x.txHash !== txHash))
		setExpired((e) => e.filter((x) => x.txHash !== txHash))
	}, [])
	/** Dismisses every notice shown; a held send that lands or expires later still gets its own. */
	const forgetNotices = useCallback(() => {
		setNotices([])
		setExpired([])
	}, [])
	return { landedLater, landedNow, markLanded, markExpired, watchLanding, notices, expired, dismiss, forgetNotices }
}

/** What a Refresh does with a held send, given its receipt read: keep it, release it after a revert, or land it. */
function refreshVerdict(u: Unsettled, r: AztecReceipt | null): "keep" | "release" | "land" {
	if (r === null || r.status === "pending" || r.status === "dropped") return "keep"
	if (r.status === "reverted") return PUBLIC_STEP[u.action] ? "release" : "keep"
	return "land"
}

/**
 * Lands `u`, a send from `from` read included after it answered otherwise, as one that answered so: shown as
 * included while its account's balances are read again under the lock. Does nothing, and returns `undefined`,
 * when `owns` says the send is no longer the caller's or the lock is taken; `took` runs once the lock is held.
 * Its hash joins `landedLater` before the lock frees, a balance read that failed or threw included, so no render
 * opens a send while the dialog that sent it still shows its first answer. With `revert`, for a send that read
 * reverted, it becomes a notice unless an open dialog watches its hash.
 */
function useLand(lock: SendLock, l: ReturnType<typeof useLanding>) {
	const { shown, landed, markLanded } = l
	return useCallback(
		(from: AztecAddress, u: Unsettled, owns: () => boolean, took: () => void, revert = false): Promise<boolean> | undefined => {
			// No await from here to `took`: another Refresh, recheck or send cannot act on this send meanwhile.
			if (!owns()) return
			const release = lock.take("send")
			if (release === null) return
			took()
			// No pending change: the balances on screen may already carry the send, read since it was held.
			const a: Activity = { action: u.action, from, amount: u.amount, changes: [], stage: "included" }
			return shown(a, release, undefined, async (watch) => {
				let read = false
				try {
					read = await landed(from, u.recipient, u.era, watch)
					return read
				} finally {
					const { action, amount, recipient } = u
					const notice = revert ? { from, action, amount, ...(recipient ? { recipient } : {}) } : undefined
					if (u.txHash) markLanded(u.txHash, read, notice)
				}
			})
		},
		[lock, shown, landed, markLanded],
	)
}

/**
 * Whether two views of `txHash`, the second asked once the first returned, each read it unknown to the node with
 * the checkpointed tip past its deadline `expiresAt`: no block to come can carry it. As for the narrow hold, this
 * trusts the node's answers, rests on one server answering each view and on no Ethereum reorganisation replacing
 * checkpoints from before that slot; a failed view, or any other answer, says nothing.
 */
async function expiredUnseen(receipts: ReceiptPort, txHash: Hex, expiresAt: bigint): Promise<boolean> {
	for (let k = 0; k < 2; k++) {
		const v = await receipts.aztecRevertView(txHash).catch(() => null)
		if (v?.receipt.status !== "dropped" || !pastExpiry(expiresAt, v.slotSeconds, v.checkpointed)) return false
	}
	return true
}

/** What a Refresh does with held send `u`, given its receipt read: `expired` for a drop `expiredUnseen` confirms. */
async function heldVerdict(receipts: ReceiptPort, u: Unsettled, r: AztecReceipt | null): Promise<"keep" | "release" | "land" | "expired"> {
	if (r?.status !== "dropped" || !u.txHash || u.expiresAt === undefined) return refreshVerdict(u, r)
	return (await expiredUnseen(receipts, u.txHash, u.expiresAt)) ? "expired" : "keep"
}

const expiredNotice = (from: AztecAddress, u: Unsettled): ExpiredNotice => {
	const { txHash = "0x", action, amount, recipient } = u
	return { txHash, from, action, amount, ...(recipient ? { recipient } : {}) }
}

/**
 * For the user's Refresh only: reads each held send's receipt and acts on it as it returns, so a read that
 * never returns holds back no other. One reverted with a public step is released. One read dropped whose
 * deadline the page read is released once `expiredUnseen`, and becomes a notice. One read included lands
 * as a send that answered so, in turn with the others this Refresh reads included, as the page shows one
 * send at a time; one whose turn finds the lock taken stays for the next Refresh.
 */
function useCheck(
	source: DataSource,
	w: ReturnType<typeof useWaits>,
	land: ReturnType<typeof useLand>,
	markExpired: (n: ExpiredNotice) => void,
) {
	const { heldNow, heldBy, hold, reverted } = w
	/** Ends held send `u` as expired, or into a revert's wait, which goes in before the hold ends so no render sees the account open. */
	const end = useCallback(
		(from: AztecAddress, u: Unsettled, how: "expired" | AztecReceipt | null) => {
			if (how === "expired") markExpired(expiredNotice(from, u))
			else if (how?.status === "reverted" && u.txHash) reverted(from, { ...u, txHash: u.txHash }, how)
			hold(from, null)
		},
		[hold, reverted, markExpired],
	)
	return useCallback(async () => {
		let turn: Promise<unknown> = Promise.resolve()
		await Promise.all(
			heldNow().map(async ([from, u]) => {
				const r = u.txHash ? await source.receipts.aztec(u.txHash).catch(() => null) : null
				const verdict = await heldVerdict(source.receipts, u, r)
				if (verdict === "keep" || heldBy(from) !== u) return
				if (verdict !== "land") return end(from, u, verdict === "expired" ? "expired" : r)
				// The queue goes on past a landing that failed, which still fails this Refresh.
				const mine = turn.then(() =>
					land(
						from,
						u,
						() => heldBy(from) === u,
						() => hold(from, null),
					),
				)
				turn = mine.catch(() => {})
				await mine
			}),
		)
	}, [source, heldNow, heldBy, hold, land, end])
}

/** Reads view `v` into timed revert `e`'s clock; whether the deadline has passed in two views running. */
function expiredBy(e: Revert, v: RevertView): boolean {
	const { receipt } = v
	if (e.start === null) {
		e.start = v.blockTime
		// A replacement that reverted it again names a block that also holds its anchor.
		if (receipt.status === "reverted" && receipt.blockHash) e.blockHash = receipt.blockHash
	}
	// Its own deadline when read, which is no later than its block's time plus the spend window.
	const { expiresAt } = e.u
	const past =
		expiresAt !== undefined
			? pastExpiry(expiresAt, v.slotSeconds, v.checkpointed)
			: e.start !== null && pastDeadline(e.start, v.slotSeconds, v.checkpointed)
	const expired = past && e.pastSeen
	e.pastSeen = past && (receipt.status === "reverted" || receipt.status === "dropped")
	return expired
}

/**
 * The end of a wait after a revert. Each read of the finalized tip at or past a kept revert's block reads that
 * send's receipt again, as its block may have been replaced and the send carried by another, and
 * `revertVerdict` decides. A timed revert whose deadline or block hash is known is read on every tip read instead,
 * through one view of the node that also gives the tip; past the deadline, a revert or a drop releases. The node runs a view's
 * calls together, so its receipt can predate its tip: only a view read right after another came back past the
 * deadline, reverted or dropped, counts. A view that fails breaks that run and reads the receipt alone, as the
 * finality wait does. A landing keeps the revert until it ends, so one that fails or finds the lock taken is
 * tried at the next read.
 */
function useRecheck(source: DataSource, w: ReturnType<typeof useWaits>, land: ReturnType<typeof useLand>) {
	const { kept, release, keeps, revertsNow, finalized, finalizedRead } = w
	// A read that answers after the page let go of this hook lands nothing. A layout cleanup runs in the commit that
	// removes the hook; a passive one can run tasks later, after such a read.
	const alive = useRef(true)
	useLayoutEffect(() => {
		alive.current = true
		return () => {
			alive.current = false
		}
	}, [])
	const act = useCallback(
		async (e: Revert, verdict: RevertVerdict) => {
			if (verdict === "keep") return
			if (verdict === "release") return release(e)
			if (verdict !== "land") {
				e.block = verdict.wait
				return
			}
			const landing = land(
				e.from,
				e.u,
				() => alive.current && keeps(e),
				() => {},
				true,
			)
			if (landing === undefined) return
			await landing
			release(e)
		},
		[keeps, release, land],
	)
	const recheck = useCallback(
		async (e: Revert, tip: number) => {
			const r = await source.receipts.aztec(e.u.txHash).catch(() => null)
			if (!keeps(e)) return
			if (e.rule.timed && e.start === null && r?.status === "reverted" && r.blockHash) e.blockHash = r.blockHash
			await act(e, revertVerdict(r, tip))
		},
		[source, keeps, act],
	)
	const recheckTimed = useCallback(
		async (e: Revert, blockHash: Hex | undefined, tip: number) => {
			// The transaction's own deadline needs no block, so the view leaves out a read that could fail it.
			const at = e.u.expiresAt === undefined ? blockHash : undefined
			const view = await source.receipts.aztecRevertView(e.u.txHash, at).catch(() => null)
			if (!keeps(e)) return
			if (view === null) {
				e.pastSeen = false
				return isFinal(e.block, tip) ? recheck(e, tip) : undefined
			}
			await act(e, revertVerdict(view.receipt, tip, expiredBy(e, view)))
		},
		[source, keeps, act, recheck],
	)
	useEffect(() => {
		if (finalized === undefined || finalizedRead === undefined || kept.size === 0) return
		for (const e of revertsNow()) {
			const { blockHash } = e
			const timed = e.rule.timed && (blockHash !== undefined || e.u.expiresAt !== undefined)
			if (e.busy || (!timed && !isFinal(e.block, finalized))) continue
			e.busy = true
			void (timed ? recheckTimed(e, blockHash, finalized) : recheck(e, finalized))
				.catch(() => {})
				.finally(() => {
					e.busy = false
				})
		}
	}, [finalized, finalizedRead, kept, revertsNow, recheck, recheckTimed])
}

/**
 * One Aztec send at a time from this page: token sends and the bridge's claims take one `SendLock`, so
 * a first send to a new recipient always goes alone and no send is proved while another is out. After
 * a shield reverts, no delivering send, claims included, until the node's finalized block reaches the block
 * it reverted in and its receipt, read again then, still reads it reverted in a final block. After an unshield
 * or a private exit reverts, no unshield or private exit, from any account, and after a private exit no public
 * exit either, until the same holds or the node's checkpointed tip has passed its deadline with the transaction
 * still reverted or dropped. After a public exit reverts, no public exit from its account until the same holds
 * as for a shield, and after a request payment reverts, no payment from any account. Read included instead, a revert lands as a held send read included does. A failed read keeps
 * every wait (`REVERT_HOLDS`).
 *
 * A send that may still land holds its account: no send from it until a Refresh the user makes reads
 * that transaction included, or reverted when it has a public step, or, when the page read its deadline, unknown to
 * the node past that deadline (`expiredUnseen`). A pending receipt or a failed read keeps the hold, and one
 * with no hash holds until the page reloads. Held in memory only, and never released by a timer. A held send read
 * included lands as one that answered so at once.
 *
 * A send that lands keeps the lock until the page has read its account's balances again, and each
 * balance shows its change as pending until its own read lands: never settled before, never twice.
 */
export function useTx(source: DataSource, refresh: () => void, lock: SendLock) {
	const client = useQueryClient()
	const holder = useSyncExternalStore(lock.subscribe, lock.holder)
	const [activity, setActivity, update] = useActivity()
	const waits = useWaits(source)
	const { holds, hold, reverted, closed, heldBy, heldElsewhere, claimsWait, reverting } = waits
	const landing = useLanding(source, refresh, setActivity, update)
	const { shown, landed, eraNow, markExpired, page } = landing
	const land = useLand(lock, landing)
	const check = useCheck(source, waits, land, markExpired)
	useRecheck(source, waits, land)

	const blocked = useCallback(
		(action: TxAction, from: AztecAddress | null): UiCode | null =>
			activity !== null
				? "TX_BUSY"
				: holder !== null
					? busyCode(holder)
					: closed(action, from, from === null ? undefined : holds.get(from)),
		[activity, holder, holds, closed],
	)

	/**
	 * Why a claim into `recipient` waits, read now: for the lock, for a send from that account that may still
	 * land, and for a reverted shield's wait, which holds claims beside `DELIVERS`.
	 */
	const claimBlocked = useCallback(
		(recipient: AztecAddress): UiCode | null => {
			const out = lock.holder()
			if (out !== null) return busyCode(out)
			return heldCode(heldBy(recipient)) ?? (claimsWait() ? "WAIT_FINALITY" : null)
		},
		[lock, heldBy, claimsWait],
	)

	const answered = useCallback(
		(action: TxAction, from: AztecAddress, sent: Sent, o: RunOptions, since: number): TxOutcome => {
			if (mayLand(action, sent)) hold(from, unsettled(action, o, since, sent.txHash, sent.expiresAt))
			const outcome = sentOutcome(action, sent)
			if (!outcome.ok && sent.status === "reverted")
				reverted(from, { ...unsettled(action, o, since, sent.txHash, sent.expiresAt), txHash: sent.txHash }, sent)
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
					refused: () => closed(action, from, heldBy(from)),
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
		[answered, hold, update, closed, heldBy],
	)

	/** Resolves once the outcome is known and, for a send that landed, once its account's balances were read again. */
	const run = useCallback(
		async (action: TxAction, from: AztecAddress, send: (on: SendHooks) => Promise<Sent>, o: RunOptions): Promise<RunOutcome> => {
			const out = lock.holder()
			const refused = out !== null ? busyCode(out) : closed(action, from, heldBy(from))
			const release = refused === null ? lock.take("send") : null
			if (release === null) return { ok: false, code: refused ?? "TX_BUSY" }
			const a: Activity = { action, from, amount: o.amount, changes: o.changes, stage: "preparing" }
			const since = eraNow()
			return shown(a, release, o.signal, async (watch): Promise<RunOutcome> => {
				const outcome = await attempt(action, from, send, o, since)
				if (outcome.ok) return { ok: true, read: await landed(from, o.recipient, since, watch) }
				refresh()
				// The refusal read the record posted now, so it is read again at once: the rest's plan drops the label left out.
				if (outcome.code === "ASP_LABEL_UNLISTED") void client.invalidateQueries({ queryKey: [ALLOW_LIST_KEY], exact: true })
				return outcome
			})
		},
		[refresh, client, closed, heldBy, attempt, shown, landed, lock, eraNow],
	)

	return { run, blocked, claimBlocked, heldElsewhere, reverting, check, activity, ...page }
}

export type Tx = ReturnType<typeof useTx>
