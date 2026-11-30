/**
 * Reads, through TanStack Query; every transaction invalidates them all. Keys name what they read and
 * for whom, so a sign-out can drop the pool side alone.
 */
import { type Query, type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query"
import { useCallback, useRef, useSyncExternalStore } from "react"
import type { Address } from "viem"
import type { AztecAddress, LabelCheck, Origin } from "../data/stack-types"
import { listPost, spendFresh } from "../data/list-post"
import type { AllowListProgress, AllowListView, AztecPort, ExitView, Session } from "../data/ports"
import { readPool } from "../data/reconcile"
import type { DataSource } from "../data/source"

export const POOL_KEY = "pool"
/** The owner's keystore step, and its runs as mutations; a sign-out drops the step, never a run's outcome. */
export const REGISTRATION_KEY = "registration"

/**
 * `recipients`: the connected Aztec accounts, whose bridges `recover` finds even with no journal here;
 * `submitting`: the notes this page is sending, read at each fetch.
 */
export function usePool(session: Session | null, recipients: readonly AztecAddress[], submitting: () => ReadonlySet<bigint>) {
	return useQuery({
		queryKey: [POOL_KEY, session?.owner ?? null, ...recipients],
		queryFn: () => readPool(session as Session, recipients, submitting),
		enabled: session !== null,
	})
}

export function useBalances(aztec: AztecPort, account: AztecAddress | null, enabled: boolean) {
	return useQuery({
		queryKey: ["aztec", account, "balances"],
		queryFn: () => aztec.balancesByLabel(account as AztecAddress),
		enabled: enabled && account !== null,
	})
}

export function usePublicBalance(aztec: AztecPort, account: AztecAddress | null, enabled: boolean) {
	return useQuery({
		queryKey: ["aztec", account, "public"],
		queryFn: () => aztec.publicBalance(account as AztecAddress),
		enabled: enabled && account !== null,
	})
}

export function useLabelNotes(aztec: AztecPort, account: AztecAddress, label: bigint) {
	return useQuery({ queryKey: ["aztec", account, "notes", label.toString()], queryFn: () => aztec.notesByLabel(account, label) })
}

export const ALLOW_LIST_KEY = "allow-list"

/** The record and its time, read at one block. */
export function useAllowList(source: DataSource, enabled: boolean) {
	return useQuery({ queryKey: [ALLOW_LIST_KEY], queryFn: () => source.allowList.current(), enabled })
}

/**
 * One label's state under `view`, keyed by what the state depends on: whether the record carries lists,
 * both lists' roots and lengths and both times, never the sequence. Never retried: the adapter decides
 * what a failed list costs.
 *
 * A new block, or the bot's re-post of the same lists, moves a time and checks again. Until that check
 * answers, the label's last settled answer for the same lists stands if the new times must give it
 * again; any other change shows no answer until its own.
 */
export function useLabelCheck(source: DataSource, view: AllowListView | undefined, label: bigint, origin: Origin) {
	const client = useQueryClient()
	const r = view?.record
	const lists = [
		ALLOW_LIST_KEY,
		"check",
		r && listPost(r),
		r?.poolRoot.toString(),
		r?.birthRoot.toString(),
		r?.poolSize.toString(),
		r?.birthSize.toString(),
		label.toString(),
		origin,
	]
	return useQuery({
		// Both times last, so `lists` finds this label's checks of the same lists at any time.
		queryKey: [...lists, r?.rootTime.toString(), view?.nowSec.toString()],
		queryFn: () => source.allowList.check(view as AllowListView, label, origin),
		enabled: view !== undefined,
		retry: false,
		placeholderData: () => {
			const last = view && lastSettled(client, lists)
			return last && standsAt(last, view) ? last : undefined
		},
	})
}

/**
 * The answer the label's checks of `lists` settled on last, at any time. None once a failure settled
 * after it, or while that failed check runs again: TanStack's own `placeholderData` argument is the
 * last query that had data, which skips a later block whose check failed.
 */
function lastSettled(client: QueryClient, lists: readonly unknown[]): LabelCheck | undefined {
	let last: Query | undefined
	let at = 0
	for (const q of client.getQueryCache().findAll({ queryKey: lists })) {
		const { dataUpdatedAt, errorUpdatedAt } = q.state
		const t = Math.max(dataUpdatedAt, errorUpdatedAt)
		// A failure wins a tie: it only keeps closed what an answer might open.
		if (t > at || (t > 0 && t === at && errorUpdatedAt === t)) {
			last = q
			at = t
		}
	}
	return last?.state.status === "success" ? (last.state.data as LabelCheck) : undefined
}

/** Whether a check of the same lists under `view` is bound to answer `last` again: both times reach a check only through the age cutoff. */
const standsAt = (last: LabelCheck, view: AllowListView): boolean => (last.state === "STALE_ROOT") !== spendFresh(view)

/** A failed refetch keeps the last proven block read, which can only be lower than the node's. */
export function useAztecProven(source: DataSource, enabled: boolean) {
	return useQuery({ queryKey: ["clock", "aztec", "proven"], queryFn: () => source.clock.aztecProven(), enabled })
}

/** The running allow-list check's tree build, `null` while none hashes. */
export function useAllowListProgress(source: DataSource): AllowListProgress | null {
	const last = useRef<AllowListProgress | null>(null)
	const subscribe = useCallback(
		(notify: () => void) =>
			source.allowList.onProgress((p) => {
				last.current = p
				notify()
			}),
		[source],
	)
	return useSyncExternalStore(subscribe, () => last.current)
}

/** `deployment:l2TxHash:messageIndexInTx`: identical exits differ only by their message index. */
export const exitKey = (v: ExitView): string => `${v.key.deployment}:${v.key.l2TxHash}:${v.key.messageIndexInTx}`

export function useExits(source: DataSource, payees: readonly Address[]) {
	return useQuery({
		queryKey: ["exits", ...payees],
		queryFn: async () => {
			const lists = await Promise.all(payees.map((p) => source.exits.tickets(p)))
			const rows = new Map<string, ExitView>()
			for (const v of lists.flat()) rows.set(exitKey(v), v)
			return [...rows.values()]
		},
		enabled: payees.length > 0,
	})
}
