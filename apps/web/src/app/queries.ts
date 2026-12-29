/**
 * Reads, through TanStack Query; every transaction invalidates them all but those that read the ASP's bot. Keys name
 * what they read and for whom, so a sign-out can drop the pool side alone.
 */
import { type QueryClient, queryOptions, useQueries, useQuery, useQueryClient } from "@tanstack/react-query"
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react"
import type { Address, Hash } from "viem"
import { codeOf, isPinFailure } from "../data/errors"
import type { AztecAddress, ExitTicket } from "../data/stack-types"
import { listPost } from "../data/list-post"
import type { AllowListProgress, AllowListView, AztecPort, ExitRow, ExitView, LabelBalances, Session } from "../data/ports"
import { readPool } from "../data/reconcile"
import type { DataSource } from "../data/source"

export const POOL_KEY = "pool"

/** What this page's bridge holds that a pool reading cannot see yet. */
export interface PageSends {
	submitting: () => ReadonlySet<bigint>
	wentThrough: () => ReadonlyMap<bigint, Hash | undefined>
}
/** The owner's keystore step, and its runs as mutations; a sign-out drops the step, never a run's outcome. */
export const REGISTRATION_KEY = "registration"

/**
 * `recipients`: the connected Aztec accounts, whose bridges `recover` finds even with no journal here;
 * `page`: the notes this page is sending and those gone through here, read at each fetch.
 */
export function usePool(session: Session | null, recipients: readonly AztecAddress[], page: PageSends) {
	return useQuery({
		queryKey: [POOL_KEY, session?.owner ?? null, ...recipients],
		queryFn: () => readPool(session as Session, recipients, page.submitting, page.wentThrough),
		enabled: session !== null,
	})
}

/** A read the wallet's discovery pin failed: only clearing the wallet's data or reloading mends it. */
const pinFailed = (q: { state: { error: unknown } }) => isPinFailure(q.state.error)
const aztecRetry = (failures: number, err: unknown) => failures < 1 && !isPinFailure(err)

/**
 * An Aztec read's retry and its reads on its own (poll, focus, reconnect): the client's, none once the wallet's
 * discovery pin failed it. A send's refresh still reads again.
 */
function useAztecRead() {
	const poll = useQueryClient().getDefaultOptions().queries?.refetchInterval
	return {
		retry: aztecRetry,
		refetchInterval: (q: { state: { error: unknown } }) => (pinFailed(q) || typeof poll !== "number" ? false : poll),
		refetchOnWindowFocus: (q: { state: { error: unknown } }) => !pinFailed(q),
		refetchOnReconnect: (q: { state: { error: unknown } }) => !pinFailed(q),
	}
}

export const balancesKey = (account: AztecAddress | null) => ["aztec", account, "balances"] as const
export const publicNotesKey = (account: AztecAddress | null) => ["aztec", account, "public-notes"] as const

/** The two label lists, each read in batches of 1,024 labels. */
export type LabelList = "balances" | "publicNotes"

const LISTS = {
	balances: { key: balancesKey, read: (aztec: AztecPort) => aztec.balancesByLabel },
	publicNotes: { key: publicNotesKey, read: (aztec: AztecPort) => aztec.publicNotesByLabel },
} as const

/** A list as one pass read it: its first `batches` batches, from label 0. */
type ShownLabels = LabelBalances & { batches: number }

/** One client's list: the batches shown for `account`, and the pass on it that ends last. */
interface ListState {
	account: AztecAddress
	batches: number
	pass: Promise<void>
}
const lists = new WeakMap<QueryClient, Map<LabelList, ListState>>()

/** `list`'s state for `account`; another account starts again from the first batch, after the last one's pass. */
function listState(client: QueryClient, list: LabelList, account: AztecAddress): ListState {
	const byList = lists.get(client) ?? new Map<LabelList, ListState>()
	lists.set(client, byList)
	const held = byList.get(list)
	if (held?.account === account) return held
	const fresh: ListState = { account, batches: 1, pass: held?.pass ?? Promise.resolve() }
	byList.set(list, fresh)
	return fresh
}

/**
 * Runs `run` once every pass asked for before it has ended. A poll or a focus joins the read already out and a read
 * asked for again cancels it, so polls never pile passes up behind a long one.
 */
function onePass<T>(state: ListState, run: () => Promise<T>): Promise<T> {
	const pass = state.pass.then(run)
	state.pass = pass.then(
		() => undefined,
		() => undefined,
	)
	return pass
}

/**
 * Every read of `list` is one pass from label 0 over every batch shown, so its rows and total come from one read
 * whatever moved meanwhile; a refresh keeps the batches shown, and only another account goes back to the first.
 */
const listQuery = (aztec: AztecPort, list: LabelList, account: AztecAddress | null, enabled: boolean) =>
	queryOptions({
		queryKey: LISTS[list].key(account),
		queryFn: ({ client, signal }): Promise<ShownLabels> => {
			const state = listState(client, list, account as AztecAddress)
			return onePass(state, async () => {
				signal.throwIfAborted()
				// Nothing is shown any more (Forget this device, or a list long unread): start again from the first batch.
				if (client.getQueryData(LISTS[list].key(account)) === undefined) state.batches = 1
				const { batches } = state
				return { ...(await LISTS[list].read(aztec)(account as AztecAddress, { batches, signal })), batches }
			})
		},
		enabled: enabled && account !== null,
	})

/**
 * One batch more of `list`, by a pass from label 0; when it fails, the list keeps its rows and batches. Its rows land
 * only if nothing asked for the list again while it ran, so an answer awaited since such a call still comes from a
 * read started after it: that call's pass, which waits for this one, then reads the batches it added.
 */
async function showMore(client: QueryClient, aztec: AztecPort, list: LabelList, account: AztecAddress, signal: AbortSignal) {
	const state = listState(client, list, account)
	const cache = client.getQueryCache()
	const queryKey = LISTS[list].key(account)
	const askedAgain = await onePass(state, async () => {
		const query = cache.find<ShownLabels>({ queryKey, exact: true })
		const shown = query?.state.data
		if (!query || !shown || shown.complete) return false
		let again = false
		const stop = cache.subscribe((e) => {
			if (e.query === query && e.type === "updated" && e.action.type === "invalidate") again = true
		})
		try {
			const batches = shown.batches + 1
			const read = await LISTS[list].read(aztec)(account, { batches, signal })
			if (lists.get(client)?.get(list) !== state || cache.find({ queryKey, exact: true }) !== query) return false
			state.batches = batches
			if (!again) client.setQueryData(queryKey, { ...read, batches })
			return again
		} finally {
			stop()
		}
	})
	if (askedAgain) await client.refetchQueries({ queryKey, exact: true }, { cancelRefetch: false })
}

/**
 * Show more on `account`'s `list`: `reading` while its pass waits or runs, `failed` after one that failed. Another
 * account, or leaving the list, calls it off.
 */
export function useShowMore(aztec: AztecPort, list: LabelList, account: AztecAddress) {
	const client = useQueryClient()
	const [phase, setPhase] = useState<{ account: AztecAddress; phase: "reading" | "failed" } | null>(null)
	const out = useRef<{ account: AztecAddress; call: AbortController } | null>(null)
	useEffect(
		() => () => {
			if (out.current?.account === account) out.current.call.abort()
		},
		[account],
	)
	const more = useCallback(() => {
		out.current?.call.abort()
		const call = new AbortController()
		out.current = { account, call }
		setPhase({ account, phase: "reading" })
		showMore(client, aztec, list, account, call.signal).then(
			() => call.signal.aborted || setPhase(null),
			() => call.signal.aborted || setPhase({ account, phase: "failed" }),
		)
	}, [client, aztec, list, account])
	return { more, phase: phase?.account === account ? phase.phase : null }
}

/** The labels read; a cut list is a prefix, which `useBalancesCut` tells. */
export function useBalances(aztec: AztecPort, account: AztecAddress | null, enabled: boolean) {
	return useQuery({ ...listQuery(aztec, "balances", account, enabled), ...useAztecRead(), select: (b) => b.rows })
}

/** Whether the account holds more labels than the page has read, from the read `useBalances` shares. */
export function useBalancesCut(aztec: AztecPort, account: AztecAddress | null, enabled: boolean): boolean {
	return useQuery({ ...listQuery(aztec, "balances", account, enabled), ...useAztecRead(), select: (b) => !b.complete }).data === true
}

/** The account's public notes by label, as `useBalances` reads its private ones. */
export function usePublicNotes(aztec: AztecPort, account: AztecAddress | null, enabled: boolean) {
	return useQuery({ ...listQuery(aztec, "publicNotes", account, enabled), ...useAztecRead(), select: (b) => b.rows })
}

/** Whether the account holds more labels of public notes than the page has read. */
export function usePublicNotesCut(aztec: AztecPort, account: AztecAddress | null, enabled: boolean): boolean {
	return useQuery({ ...listQuery(aztec, "publicNotes", account, enabled), ...useAztecRead(), select: (b) => !b.complete }).data === true
}

export function usePublicBalance(aztec: AztecPort, account: AztecAddress | null, enabled: boolean) {
	return useQuery({
		queryKey: ["aztec", account, "public"],
		queryFn: () => aztec.publicBalance(account as AztecAddress),
		enabled: enabled && account !== null,
		...useAztecRead(),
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
		retry: (failures: number, err: unknown) => aztecRetry(failures, err) && codeOf(err) !== EVENTS_UNREADABLE,
	})

/** Stops reading on its own (poll, focus, reconnect) once the wallet cannot decode the events; an action still reads again. */
export function useRequestCodes(aztec: AztecPort, account: AztecAddress | null, enabled: boolean) {
	const poll = useQueryClient().getDefaultOptions().queries?.refetchInterval
	return useQuery({
		...requestCodesQuery(aztec, account),
		enabled: enabled && account !== null,
		refetchInterval: (q) => (unreadable(q) || pinFailed(q) || typeof poll !== "number" ? false : poll),
		refetchOnWindowFocus: (q) => !unreadable(q) && !pinFailed(q),
		refetchOnReconnect: (q) => !unreadable(q) && !pinFailed(q),
	})
}

/**
 * Polls while on screen, a paid request too, so a payment the chain drops reads "waiting" again. A
 * failed poll is not retried. Once the query has answered, a failure stays its error through any
 * refetch until a poll succeeds; one that never answered is pending ("Checking") while it refetches.
 */
export function useRequestStatus(source: DataSource, commitment: bigint) {
	const poll = useQueryClient().getDefaultOptions().queries?.refetchInterval
	return useQuery({
		queryKey: ["request-status", commitment.toString()],
		queryFn: () => source.receipts.requestStatus(commitment),
		retry: false,
		refetchInterval: typeof poll === "number" ? poll : false,
	})
}

/** Which of the token's sets a label's notes are read from: its private balances, or its public notes. */
export type NoteSet = "private" | "public"

export const labelNotesKey = (account: AztecAddress, label: bigint, set: NoteSet = "private") =>
	["aztec", account, set === "public" ? "public-note-values" : "notes", label.toString()] as const

const labelNotes = (aztec: AztecPort, account: AztecAddress, label: bigint, enabled = true, set: NoteSet = "private") =>
	queryOptions({
		queryKey: labelNotesKey(account, label, set),
		queryFn: () => (set === "public" ? aztec.publicNoteValues(account, label) : aztec.notesByLabel(account, label)),
		enabled,
	})

export function useLabelNotes(aztec: AztecPort, account: AztecAddress, label: bigint, set: NoteSet = "private") {
	return useQuery({ ...labelNotes(aztec, account, label, true, set), ...useAztecRead() })
}

/** Each label's notes under the key `useLabelNotes` reads, so a dialog and a row share one read; `enabled[i]` gates label i. */
export function useLabelsNotes(aztec: AztecPort, account: AztecAddress, labels: readonly bigint[], enabled: readonly boolean[]) {
	const read = useAztecRead()
	return useQueries({ queries: labels.map((label, i) => ({ ...labelNotes(aztec, account, label, enabled[i] ?? false), ...read })) })
}

export const ASP_RECORD_KEY = "asp-record"

/**
 * The pace of a read that can reach the ASP's bot: the same whether the tab shows or not, and nothing on focus, so no
 * read follows what the user does. A computer asleep or a tab the browser froze runs no timer; the reads catch up when
 * it wakes.
 */
const STEADY = { refetchIntervalInBackground: true, refetchOnWindowFocus: false } as const
/** `STEADY` for the reads that reach the ASP's bot, which a network coming back does not bring forward either. */
const BOT_PACE = { ...STEADY, refetchOnReconnect: false } as const

/**
 * The ASP record's background read, where the build has one and an Aztec wallet is `connected`, at the interval its last
 * answer names; before one, at the page's poll; at a `STEADY` pace, so a computer asleep or a tab the browser froze can
 * hold a record older than one interval. A read under way at a disconnect ends by itself.
 */
export function useAspRecord(source: DataSource, connected: boolean) {
	const poll = useQueryClient().getDefaultOptions().queries?.refetchInterval
	const { aspRecord } = source
	return useQuery({
		queryKey: [ASP_RECORD_KEY],
		queryFn: () => (aspRecord ? aspRecord.read() : Promise.reject(new Error("no ASP record on this build"))),
		enabled: aspRecord !== undefined && connected,
		retry: false,
		refetchInterval: (q) => (typeof poll === "number" ? (q.state.data?.everyMs ?? poll) : false),
		...BOT_PACE,
	})
}

/** The reads that reach the ASP's bot, whose pace nothing the user does moves. */
const readsBot = (q: { queryKey: readonly unknown[] }) => q.queryKey[0] === ASP_RECORD_KEY || q.queryKey[0] === LIST_LOAD_KEY

/** A refresh the user asks for: every query but those that reach the ASP's bot. */
export const refreshAll = (client: QueryClient) => client.invalidateQueries({ predicate: (q) => !readsBot(q) })

/**
 * After a transaction, `refreshAll` less the allow list's record and label checks: they keep the page's poll, so nothing
 * in the allow list's reads follows when a transaction ended.
 */
export const refreshAfterTx = (client: QueryClient) =>
	client.invalidateQueries({ predicate: (q) => !readsBot(q) && q.queryKey[0] !== ALLOW_LIST_KEY })

export const ALLOW_LIST_KEY = "allow-list"
export const LIST_LOAD_KEY = "allow-list-load"

/**
 * The allow list's background load, the page's only read of the lists from the bot, while an Aztec wallet is
 * `connected`, at the page's poll and `BOT_PACE`, so no load follows what the user does: a send waits for the next one
 * rather than asking for it. A load that changed what is loaded has the record and the label checks read again; a
 * disconnect forgets what is loaded.
 */
export function useListLoads(source: DataSource, connected: boolean) {
	const client = useQueryClient()
	const { allowList } = source
	useEffect(() => {
		if (!connected) allowList.forget()
	}, [allowList, connected])
	return useQuery({
		queryKey: [LIST_LOAD_KEY],
		queryFn: async () => {
			const { ended } = await source.allowList.load()
			// Not awaited: the worker's step waits behind checks, and the next poll is timed from this answer.
			void ended.then((changed) => {
				if (changed) void client.invalidateQueries({ queryKey: [ALLOW_LIST_KEY] })
			})
			return null
		},
		enabled: connected,
		retry: false,
		...BOT_PACE,
	})
}

/** The record and its time, read at one block, at the page's poll (`STEADY`); a label row checks it against the lists loaded. */
export function useAllowList(source: DataSource, enabled: boolean) {
	return useQuery({ queryKey: [ALLOW_LIST_KEY], queryFn: () => source.allowList.current(), enabled, ...STEADY })
}

/**
 * One label's state under `view`, keyed by what the state depends on: whether the record carries lists and
 * both lists' roots and lengths, never the sequence or a time. No record ages out, so a new block or a
 * re-post of the same lists keeps the answer, and other lists show no answer until their own check. Never
 * retried: the adapter decides what a failed list costs.
 */
export function useLabelCheck(source: DataSource, view: AllowListView | undefined, label: bigint) {
	return useQuery(labelCheck(source, view, label))
}

/** `useLabelCheck` for each of `labels`, under the same keys. */
export function useLabelChecks(source: DataSource, view: AllowListView | undefined, labels: readonly bigint[]) {
	return useQueries({ queries: labels.map((l) => labelCheck(source, view, l)) })
}

/** A label's check under `view`: the lists it checks, then the label. */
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
	]
}

function labelCheck(source: DataSource, view: AllowListView | undefined, label: bigint) {
	return queryOptions({
		queryKey: labelCheckKey(view, label),
		queryFn: () => source.allowList.check(view as AllowListView, label),
		enabled: view !== undefined,
		retry: false,
		// A check reads only the lists loaded, so a failed one answers again once a load has loaded them.
		...STEADY,
	})
}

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
 * Most tickets one batched collect carries here. The client keeps Multicall3's code once it reads it;
 * a read that failed answers 0 and runs again on the next read, such as a Refresh's.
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
