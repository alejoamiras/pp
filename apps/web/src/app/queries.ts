/**
 * Reads, through TanStack Query; every transaction invalidates them all. Keys name what they read and
 * for whom, so a sign-out can drop the pool side alone.
 */
import { type Query, type QueryClient, queryOptions, useQueries, useQuery, useQueryClient } from "@tanstack/react-query"
import { useCallback, useRef, useState, useSyncExternalStore } from "react"
import type { Address } from "viem"
import { codeOf, StatusLimitReached } from "../data/errors"
import type { AztecAddress, ExitTicket, LabelCheck } from "../data/stack-types"
import { listPost, spendFresh } from "../data/list-post"
import type { AllowListProgress, AllowListView, AztecPort, ExitRow, ExitView, Session } from "../data/ports"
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

export const balancesKey = (account: AztecAddress | null) => ["aztec", account, "balances"] as const

const balances = (aztec: AztecPort, account: AztecAddress | null, enabled: boolean) =>
	queryOptions({
		queryKey: balancesKey(account),
		queryFn: () => aztec.balancesByLabel(account as AztecAddress),
		enabled: enabled && account !== null,
	})

/** The labels read; a cut list is a prefix, which `useBalancesCut` tells. */
export function useBalances(aztec: AztecPort, account: AztecAddress | null, enabled: boolean) {
	return useQuery({ ...balances(aztec, account, enabled), select: (b) => b.rows })
}

/** Whether the account holds more labels than the page could read, from the read `useBalances` shares. */
export function useBalancesCut(aztec: AztecPort, account: AztecAddress | null, enabled: boolean): boolean {
	return useQuery({ ...balances(aztec, account, enabled), select: (b) => !b.complete }).data === true
}

export function usePublicBalance(aztec: AztecPort, account: AztecAddress | null, enabled: boolean) {
	return useQuery({
		queryKey: ["aztec", account, "public"],
		queryFn: () => aztec.publicBalance(account as AztecAddress),
		enabled: enabled && account !== null,
	})
}

/** The one read that holds a request's key: it stays in this cache, never in a pending record or a log. */
export const requestsKey = (account: AztecAddress | null) => ["aztec", account, "requests"] as const

const EVENTS_UNREADABLE = "EVENTS_UNREADABLE"
const unreadable = (q: { state: { error: unknown } }) => codeOf(q.state.error) === EVENTS_UNREADABLE

/**
 * The account's request codes, shared by `useQuery` and `fetchQuery`: a `fetchQuery` without this `retry`
 * takes the client's default and retries a refusal that only a newer wallet changes.
 */
export const requestCodesQuery = (aztec: AztecPort, account: AztecAddress | null) =>
	queryOptions({
		queryKey: requestsKey(account),
		queryFn: () => aztec.requestCodes(account as AztecAddress),
		retry: (failures: number, err: unknown) => failures < 1 && codeOf(err) !== EVENTS_UNREADABLE,
	})

/** Stops reading on its own (poll, focus, reconnect) once the wallet cannot decode the events; an action still reads again. */
export function useRequestCodes(aztec: AztecPort, account: AztecAddress | null, enabled: boolean) {
	const poll = useQueryClient().getDefaultOptions().queries?.refetchInterval
	return useQuery({
		...requestCodesQuery(aztec, account),
		enabled: enabled && account !== null,
		refetchInterval: (q) => (unreadable(q) || typeof poll !== "number" ? false : poll),
		refetchOnWindowFocus: (q) => !unreadable(q),
		refetchOnReconnect: (q) => !unreadable(q),
	})
}

const limited = (q: { state: { error: unknown } }) => q.state.error instanceof StatusLimitReached

/**
 * Polls while on screen, a paid request too, so a payment the chain drops reads "waiting" again. A
 * failed poll is not retried. Once the query has answered, a failure stays its error through any
 * refetch until a poll succeeds; one that never answered is pending ("Checking") while it refetches.
 * Once a poll in this mount stops at its page limit the query reads nothing more (poll, focus,
 * reconnect, a refresh after another send); mounting the list reads again.
 */
export function useRequestStatus(source: DataSource, commitment: bigint) {
	const client = useQueryClient()
	const poll = client.getDefaultOptions().queries?.refetchInterval
	const queryKey = ["request-status", commitment.toString()]
	// Counted, not timed: a clock step or a remount in the same millisecond cannot move the latch.
	const [errorsAtMount] = useState(() => client.getQueryState(queryKey)?.errorUpdateCount ?? 0)
	return useQuery({
		queryKey,
		queryFn: () => source.receipts.requestStatus(commitment),
		enabled: (q) => !(limited(q) && q.state.errorUpdateCount > errorsAtMount),
		retry: false,
		refetchInterval: typeof poll === "number" ? poll : false,
	})
}

export const labelNotesKey = (account: AztecAddress, label: bigint) => ["aztec", account, "notes", label.toString()] as const

const labelNotes = (aztec: AztecPort, account: AztecAddress, label: bigint, enabled = true) =>
	queryOptions({ queryKey: labelNotesKey(account, label), queryFn: () => aztec.notesByLabel(account, label), enabled })

export function useLabelNotes(aztec: AztecPort, account: AztecAddress, label: bigint) {
	return useQuery(labelNotes(aztec, account, label))
}

/** Each label's notes under the key `useLabelNotes` reads, so a dialog and a row share one read; `enabled[i]` gates label i. */
export function useLabelsNotes(aztec: AztecPort, account: AztecAddress, labels: readonly bigint[], enabled: readonly boolean[]) {
	return useQueries({ queries: labels.map((label, i) => labelNotes(aztec, account, label, enabled[i] ?? false)) })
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
export function useLabelCheck(source: DataSource, view: AllowListView | undefined, label: bigint) {
	return useQuery(labelCheck(useQueryClient(), source, view, label))
}

/** `useLabelCheck` for each of `labels`, under the same keys. */
export function useLabelChecks(source: DataSource, view: AllowListView | undefined, labels: readonly bigint[]) {
	const client = useQueryClient()
	return useQueries({ queries: labels.map((l) => labelCheck(client, source, view, l)) })
}

/** A label's check under `view`: the lists it checks first and both times last, so the key without its last two finds the label's checks of the same lists at any time. */
export function labelCheckKey(view: AllowListView | undefined, label: bigint) {
	const r = view?.record
	return [
		ALLOW_LIST_KEY,
		"check",
		r && listPost(r),
		r?.poolRoot.toString(),
		r?.birthRoot.toString(),
		r?.poolSize.toString(),
		r?.birthSize.toString(),
		label.toString(),
		r?.rootTime.toString(),
		view?.nowSec.toString(),
	]
}

function labelCheck(client: QueryClient, source: DataSource, view: AllowListView | undefined, label: bigint) {
	const queryKey = labelCheckKey(view, label)
	const lists = queryKey.slice(0, -2)
	return queryOptions({
		queryKey,
		queryFn: () => source.allowList.check(view as AllowListView, label),
		enabled: view !== undefined,
		retry: false,
		placeholderData: (): LabelCheck | undefined => {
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

let finalizedReads = 0

/**
 * The node's finalized block, and `read`, which moves at every read that lands, even one of the same block, as a
 * timestamp in the same millisecond does not. A failed refetch keeps the last read, which can only be lower than the node's.
 */
export function useAztecFinalized(source: DataSource, enabled: boolean) {
	return useQuery({
		queryKey: ["clock", "aztec", "finalized"],
		queryFn: async () => ({ block: await source.clock.aztecFinalized(), read: ++finalizedReads }),
		enabled,
	})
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
export const exitKey = (v: Pick<ExitRow, "key">): string =>
	`${v.key.deployment}:${v.key.l2TxHash}:${v.key.messageIndexInTx}${"unread" in v.key && v.key.unread ? `:unread:${v.key.unread.toLowerCase()}` : ""}`

/** One list per payee, so a payee that cannot be read hides only its own exits. */
export function useExits(source: DataSource, payees: readonly Address[]) {
	return useQueries({
		queries: payees.map((p) => ({ queryKey: ["exits", p], queryFn: () => source.exits.tickets(p) })),
		combine: (lists) => {
			const rows = new Map<string, ExitRow>()
			for (const l of lists) for (const v of l.data ?? []) rows.set(exitKey(v), v)
			return {
				rows: [...rows.values()],
				failed: lists.flatMap((l, i) => (l.isError ? [{ payee: payees[i] as Address, refetch: l.refetch }] : [])),
				// Until every payee has answered once, "no exits" is not yet known.
				pending: lists.some((l) => l.isPending),
				paused: lists.some((l) => l.isPaused),
			}
		},
	})
}

type ReadRow = ExitRow & { ticket: ExitTicket }

const exitStatus = (source: DataSource, row: ReadRow) =>
	queryOptions({ queryKey: ["exits", "status", exitKey(row)], queryFn: () => source.exits.status(row.ticket) })

/** A listed exit's status, read on its own: a row keeps its last status while the next read waits. */
export function useExitStatus(source: DataSource, row: ReadRow) {
	return useQuery(exitStatus(source, row))
}

/**
 * Most tickets one batched collect carries here. The client reads Multicall3's code once, in its
 * deployment check, so a Refresh gets the same answer; only a deployment check that failed runs again.
 */
export function useSettleLimit(source: DataSource) {
	return useQuery({ queryKey: ["exits", "settle-limit"], queryFn: () => source.exits.settleLimit() })
}

/** The listed exits whose status reads answered and did not fail last, through the rows' own reads. */
export function useExitViews(source: DataSource, rows: readonly ExitRow[]): ExitView[] {
	const read = rows.filter((r): r is ReadRow => r.ticket !== null)
	return useQueries({
		queries: read.map((row) => exitStatus(source, row)),
		combine: (statuses) =>
			statuses.flatMap((s, i) => {
				const row = read[i]
				return row && !s.isError && s.data !== undefined ? [{ key: row.key, ticket: row.ticket, status: s.data }] : []
			}),
	})
}
