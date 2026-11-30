import { type QueryClient, useQueryClient } from "@tanstack/react-query"
import { useCallback, useRef, useState } from "react"
import type { Hex } from "viem"
import type { AztecAddress } from "../data/stack-types"
import { isWalletRefusal, type UiCode } from "../data/errors"
import type { Activity, Change, Stage } from "../data/pending"
import type { Sent } from "../data/ports"
import type { DataSource } from "../data/source"
import { beforeHandoffOutcome, isFinal, MAKES_CHANGE, REVERT_WAITS_FINALITY, sentOutcome, type TxAction, type TxOutcome } from "../data/tx"
import { useAztecProven } from "./queries"

/** A send from one account that may still land: `txHash` is what a Refresh reads, absent when the wallet's send threw. */
type Unsettled = { action: TxAction; txHash?: Hex }

/** Whether `sent` may still land on Aztec, and so must hold its account. */
const mayLand = (sent: Sent): boolean => sent.status === "unconfirmed" || sent.status === "dropped"

const heldCode = (u: Unsettled | undefined): UiCode | null => (u ? (u.txHash ? "TX_UNSETTLED" : "TX_UNSETTLED_NO_HASH") : null)

/** A wallet that never answers a read must not hold every send: past this, the pending change is dropped unread. */
export const READ_WAIT_MS = 30_000

/** Resolves once none of `from`'s Aztec reads is fetching, so the re-read a refresh started has landed. */
function readsLanded(client: QueryClient, from: AztecAddress): Promise<void> {
	const busy = () => client.isFetching({ queryKey: ["aztec", from] }) > 0
	if (!busy()) return Promise.resolve()
	return new Promise((resolve) => {
		const stop = client.getQueryCache().subscribe(() => {
			if (busy()) return
			stop()
			resolve()
		})
	})
}

/** Waits, at most `READ_WAIT_MS`, for the re-read of `from`'s balances that a refresh started; whether it landed. */
async function reread(client: QueryClient, timer: DataSource["timer"], from: AztecAddress): Promise<boolean> {
	const stop = new AbortController()
	const landed = await Promise.race([
		readsLanded(client, from).then(() => true),
		timer.sleep(READ_WAIT_MS, stop.signal).then(() => false),
	])
	stop.abort()
	return landed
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
}

export interface SendHooks {
	/** The wallet holds the request. */
	handedOff(): void
	/** The wallet returned a hash: the transaction is proved and sent. */
	sent(): void
}

/**
 * One Aztec send at a time from this page, so a first send to a new recipient always goes alone; and
 * after an unshield or a private exit reverts, no change-making spend until the node's proven block
 * reaches the block it reverted in. A failed read of the proven block keeps the wait.
 *
 * A send that may still land holds its account: no send from it until a Refresh the user makes reads
 * that transaction included or reverted. A pending receipt or a failed read keeps the hold, and one
 * with no hash holds until the page reloads. Held in memory only, and never released by a timer.
 *
 * A send that lands keeps the lock, and its pending change, until the page has read its account's
 * balances again: the change shows as pending until a read confirms it, never as settled before.
 */
export function useTx(source: DataSource, refresh: () => void) {
	const client = useQueryClient()
	const busy = useRef(false)
	const [activity, setActivity] = useState<Activity | null>(null)
	const [revertBlock, setRevertBlock] = useState<number | null>(null)
	const [known, setKnown] = useState<ReadonlySet<AztecAddress>>(() => new Set())
	const held = useRef(new Map<AztecAddress, Unsettled>())
	const [holds, setHolds] = useState<ReadonlyMap<AztecAddress, Unsettled>>(() => new Map())
	const proven = useAztecProven(source, revertBlock !== null).data
	const waitingFinality = revertBlock !== null && !isFinal(revertBlock, proven)

	const hold = useCallback((from: AztecAddress, u: Unsettled | null) => {
		if (u === null) held.current.delete(from)
		else held.current.set(from, u)
		setHolds(new Map(held.current))
	}, [])

	const reverted = useCallback((action: TxAction, block: number) => {
		if (REVERT_WAITS_FINALITY.has(action)) setRevertBlock((b) => Math.max(b ?? 0, block))
	}, [])

	const closed = useCallback(
		(action: TxAction, u: Unsettled | undefined): UiCode | null =>
			heldCode(u) ?? (MAKES_CHANGE.has(action) && waitingFinality ? "WAIT_FINALITY" : null),
		[waitingFinality],
	)

	const blocked = useCallback(
		(action: TxAction, from: AztecAddress | null): UiCode | null =>
			activity !== null ? "TX_BUSY" : closed(action, from === null ? undefined : holds.get(from)),
		[activity, holds, closed],
	)

	const answered = useCallback(
		(action: TxAction, from: AztecAddress, sent: Sent, recipient: AztecAddress | undefined): TxOutcome => {
			if (mayLand(sent)) hold(from, { action, ...(sent.txHash ? { txHash: sent.txHash } : {}) })
			const outcome = sentOutcome(action, sent)
			if (!outcome.ok && sent.status === "reverted") reverted(action, sent.block)
			if (outcome.ok && recipient) setKnown((k) => new Set(k).add(recipient))
			return outcome
		},
		[hold, reverted],
	)

	const attempt = useCallback(
		async (action: TxAction, from: AztecAddress, send: (on: SendHooks) => Promise<Sent>, o: RunOptions): Promise<TxOutcome> => {
			const stage = (s: Stage) => {
				setActivity((a) => (a === null ? a : { ...a, stage: s }))
				o.onStage?.(s)
			}
			let handed = false
			try {
				const sent = await send({
					handedOff() {
						handed = true
						stage("wallet")
					},
					sent: () => stage("sent"),
				})
				const outcome = answered(action, from, sent, o.recipient)
				if (outcome.ok) stage("included")
				return outcome
			} catch (err) {
				if (!handed) return beforeHandoffOutcome(err)
				// Past the handoff, only a trusted refusal shape is a no; anything else may hide a send that went out.
				if (isWalletRefusal(err)) return { ok: false, code: "WALLET_REJECTED" }
				hold(from, { action })
				return { ok: false, code: "UNKNOWN" }
			}
		},
		[answered, hold],
	)

	/** Resolves once the outcome is known and, for a send that landed, once its account's balances were read again. */
	const run = useCallback(
		async (action: TxAction, from: AztecAddress, send: (on: SendHooks) => Promise<Sent>, o: RunOptions): Promise<RunOutcome> => {
			const refused = busy.current ? "TX_BUSY" : closed(action, held.current.get(from))
			if (refused !== null) return { ok: false, code: refused }
			busy.current = true
			setActivity({ action, from, amount: o.amount, changes: o.changes, stage: "preparing" })
			try {
				const outcome = await attempt(action, from, send, o)
				refresh()
				return outcome.ok ? { ok: true, read: await reread(client, source.timer, from) } : outcome
			} finally {
				busy.current = false
				setActivity(null)
			}
		},
		[refresh, closed, attempt, client, source],
	)

	/** For the user's Refresh only: reads each held send's receipt and releases those included or reverted. */
	const check = useCallback(async () => {
		await Promise.all(
			[...held.current].map(async ([from, u]) => {
				if (!u.txHash) return
				const r = await source.receipts.aztec(u.txHash).catch(() => null)
				if (r === null || r.status === "pending" || held.current.get(from) !== u) return
				if (r.status === "reverted") reverted(u.action, r.block)
				hold(from, null)
			}),
		)
	}, [source, hold, reverted])

	return { run, blocked, check, activity, isNewRecipient: (r: AztecAddress) => !known.has(r) }
}

export type Tx = ReturnType<typeof useTx>
