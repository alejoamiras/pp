/**
 * Reads, through TanStack Query; every transaction invalidates them all but those that read the ASP's bot. Keys name
 * what they read and for whom, so a sign-out can drop the pool side alone.
 */
import { type QueryClient, queryOptions, skipToken, useQueries, useQuery, useQueryClient } from "@tanstack/react-query"
import { useCallback, useEffect, useReducer, useRef, useSyncExternalStore } from "react"
import type { Address, Hash } from "viem"
import { codeOf } from "../data/errors"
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

/**
 * A list query's Show more: `asked` until a pass that reads one batch more ends, `failed` after one that failed. Only a
 * pass that was not cancelled moves it: a cancelled one leaves it to the next pass, which carries the ask, a poll's
 * or a remount's too, since the user did ask. Keyed by the query, so it is one account's and goes with its data.
 */
const more = new WeakMap<object, "asked" | "failed">()

const DEPLOYMENT_MISMATCH = "DEPLOYMENT_MISMATCH"
const mismatched = (q: { state: { error: unknown } }) => codeOf(q.state.error) === DEPLOYMENT_MISMATCH

/**
 * A token read the deployment refused (`DEPLOYMENT_MISMATCH`: a hub of another kind than the build's, or no contract
 * where the deployment names one) fails the same way until the page loads again: it is not retried, and nothing reads
 * it again on its own. An action, or a Refresh, still reads it.
 */
function useTokenReadPoll() {
	const poll = useQueryClient().getDefaultOptions().queries?.refetchInterval
	return {
		retry: (failures: number, err: unknown) => failures < 1 && codeOf(err) !== DEPLOYMENT_MISMATCH,
		refetchInterval: (q: { state: { error: unknown } }) => (mismatched(q) || typeof poll !== "number" ? false : poll),
		refetchOnWindowFocus: (q: { state: { error: unknown } }) => !mismatched(q),
		refetchOnReconnect: (q: { state: { error: unknown } }) => !mismatched(q),
	}
}

/**
 * Every read of `list` is one pass from label 0 over the batches its data holds, and one more while Show more asks, so
 * its rows and total come from one read whatever moved meanwhile, and the batches grow only with a pass that read
 * them. A cancelled pass reads no page after the one out, which may stay open: nothing bounds a wallet's answer.
 */
const listQuery = (aztec: AztecPort, list: LabelList, account: AztecAddress | null, enabled: boolean) =>
	queryOptions({
		queryKey: LISTS[list].key(account),
		queryFn: async ({ client, queryKey, signal }): Promise<ShownLabels> => {
			const query = client.getQueryCache().find<ShownLabels>({ queryKey, exact: true })
			const asked = query !== undefined && more.get(query) === "asked"
			const batches = (query?.state.data?.batches ?? 1) + (asked ? 1 : 0)
			try {
				const read = await LISTS[list].read(aztec)(account as AztecAddress, { batches, signal })
				if (asked && !signal.aborted) more.delete(query)
				return { ...read, batches }
			} catch (e) {
				// Spent: a retry, and every pass after it, reads the batches shown.
				if (asked && !signal.aborted) more.set(query, "failed")
				throw e
			}
		},
		enabled: enabled && account !== null,
	})

/**
 * Show more on `account`'s `list`: asks its query for one batch more and reads it again, cancelling the read out, as
 * a refresh does. `phase` is `asked` while a pass that carries the ask runs, `failed` after one failed. Its read is
 * enabled: call it only where the list's own read is, as the cut notice does.
 */
export function useShowMore(aztec: AztecPort, list: LabelList, account: AztecAddress) {
	const client = useQueryClient()
	// Renders again as the query's reads start, fail and end, which is when its Show more moves.
	const { isFetching } = useQuery({
		...listQuery(aztec, list, account, true),
		...useTokenReadPoll(),
		notifyOnChangeProps: ["isFetching", "failureCount", "dataUpdatedAt"],
	})
	const [, rerender] = useReducer((n: number) => n + 1, 0)
	const query = client.getQueryCache().find({ queryKey: LISTS[list].key(account), exact: true })
	const ask = useCallback(() => {
		const queryKey = LISTS[list].key(account)
		const q = client.getQueryCache().find({ queryKey, exact: true })
		if (q === undefined) return
		more.set(q, "asked")
		rerender()
		void client.refetchQueries({ queryKey, exact: true })
	}, [client, list, account])
	const marked = query ? more.get(query) : undefined
	// An ask whose pass was cancelled with no read after it is offered again; the next pass still carries it.
	return { more: ask, phase: marked === "asked" && !isFetching ? undefined : marked }
}

/** The labels read; a cut list is a prefix, which `useBalancesCut` tells. */
export function useBalances(aztec: AztecPort, account: AztecAddress | null, enabled: boolean) {
	return useQuery({ ...listQuery(aztec, "balances", account, enabled), ...useTokenReadPoll(), select: (b) => b.rows })
}

/** Whether the account holds more labels than the page has read, from the read `useBalances` shares. */
export function useBalancesCut(aztec: AztecPort, account: AztecAddress | null, enabled: boolean): boolean {
	return useQuery({ ...listQuery(aztec, "balances", account, enabled), ...useTokenReadPoll(), select: (b) => !b.complete }).data === true
}

/** The account's public notes by label, as `useBalances` reads its private ones. */
export function usePublicNotes(aztec: AztecPort, account: AztecAddress | null, enabled: boolean) {
	return useQuery({ ...listQuery(aztec, "publicNotes", account, enabled), ...useTokenReadPoll(), select: (b) => b.rows })
}

/** Whether the account holds more labels of public notes than the page has read. */
export function usePublicNotesCut(aztec: AztecPort, account: AztecAddress | null, enabled: boolean): boolean {
	return (
		useQuery({ ...listQuery(aztec, "publicNotes", account, enabled), ...useTokenReadPoll(), select: (b) => !b.complete }).data === true
	)
}

export function usePublicBalance(aztec: AztecPort, account: AztecAddress | null, enabled: boolean) {
	return useQuery({
		queryKey: ["aztec", account, "public"],
		queryFn: () => aztec.publicBalance(account as AztecAddress),
		enabled: enabled && account !== null,
		...useTokenReadPoll(),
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
		retry: (failures: number, err: unknown) => failures < 1 && codeOf(err) !== EVENTS_UNREADABLE && codeOf(err) !== DEPLOYMENT_MISMATCH,
	})

/**
 * Stops reading on its own (poll, focus, reconnect) once the wallet cannot decode the events or the deployment refused
 * the read; an action still reads again.
 */
export function useRequestCodes(aztec: AztecPort, account: AztecAddress | null, enabled: boolean) {
	const poll = useQueryClient().getDefaultOptions().queries?.refetchInterval
	const stopped = (q: { state: { error: unknown } }) => unreadable(q) || mismatched(q)
	return useQuery({
		...requestCodesQuery(aztec, account),
		enabled: enabled && account !== null,
		refetchInterval: (q) => (stopped(q) || typeof poll !== "number" ? false : poll),
		refetchOnWindowFocus: (q) => !stopped(q),
		refetchOnReconnect: (q) => !stopped(q),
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
	return useQuery({ ...labelNotes(aztec, account, label, true, set), ...useTokenReadPoll() })
}

/** Each label's notes under the key `useLabelNotes` reads, so a dialog and a row share one read; `enabled[i]` gates label i. */
export function useLabelsNotes(aztec: AztecPort, account: AztecAddress, labels: readonly bigint[], enabled: readonly boolean[]) {
	const poll = useTokenReadPoll()
	return useQueries({ queries: labels.map((label, i) => ({ ...labelNotes(aztec, account, label, enabled[i] ?? false), ...poll })) })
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

/**
 * Where a payee's listings keep the rows they read that its last complete list does not show. Nothing fetches it, and
 * nothing collects it while the screen is away, since a listing reads on; a listing that ends well empties it, and
 * Forget this device clears it.
 */
const readSoFar = (p: Address) =>
	queryOptions<readonly ExitRow[]>({
		queryKey: ["exits", p, "read so far"],
		queryFn: skipToken,
		gcTime: Number.POSITIVE_INFINITY,
		structuralSharing: false,
	})

/** The transactions that `rows` holds read rows of. */
const readTxs = (rows: readonly ExitRow[]): Set<string> => new Set(rows.filter((r) => !r.key.unread).map((r) => r.key.l2TxHash))

/**
 * `last`, one listing's complete list, then `since`, each row once by key. An unread row gives way to a read row of its
 * transaction from another listing: one of `last` to one of `since`, and one of `since` to one of either.
 */
function shownRows(into: Map<string, ExitRow>, last: readonly ExitRow[], since: readonly ExitRow[]): void {
	const readSince = readTxs(since)
	const readEither = new Set([...readTxs(last), ...readSince])
	for (const r of last) if (!(r.key.unread && readSince.has(r.key.l2TxHash))) into.set(exitKey(r), r)
	for (const r of since) if (!(r.key.unread && readEither.has(r.key.l2TxHash))) into.set(exitKey(r), r)
}

/** The rows of `rows` that `known` does not hold, now added to it. */
function newRows(known: Set<string>, rows: readonly ExitRow[]): ExitRow[] {
	const add: ExitRow[] = []
	for (const r of rows) {
		const k = exitKey(r)
		if (known.has(k)) continue
		known.add(k)
		add.push(r)
	}
	return add
}

/** How many new rows of one kind a listing writes as soon as it reads them, before it starts batching them. */
const AT_ONCE = 8

/** One kind of new rows: each of the first `AT_ONCE` due at once, then those waiting once they reach half the screen. */
class Batch {
	written = 0
	waiting = 0
	due(onScreen: number): boolean {
		return this.waiting > 0 && (this.written < AT_ONCE || this.waiting * 2 >= onScreen)
	}
	flush(): void {
		this.written += this.waiting
		this.waiting = 0
	}
}

/** What a finished listing leaves in `readSoFar`: one shared empty list, so writing it again changes nothing. */
const NONE: readonly ExitRow[] = []

/**
 * How many rows the screen shows for one payee, kept as a listing writes rows read since: an unread row and a read one of
 * its transaction from another listing show as the read one, as `shownRows` has them.
 */
class Screen {
	size: number
	private readonly read: Set<string>
	private readonly unread = new Map<string, number>()
	constructor(last: readonly ExitRow[], since: readonly ExitRow[]) {
		const rows = new Map<string, ExitRow>()
		shownRows(rows, last, since)
		this.size = rows.size
		this.read = new Set([...readTxs(last), ...readTxs(since)])
		for (const r of rows.values()) if (r.key.unread) this.unread.set(r.key.l2TxHash, (this.unread.get(r.key.l2TxHash) ?? 0) + 1)
	}
	/** Whether `r`, written now, would not show: an unread row of a transaction shown read. */
	hides(r: ExitRow): boolean {
		return r.key.unread !== undefined && this.read.has(r.key.l2TxHash)
	}
	/** Whether `r`, written now, would take the place of unread rows. */
	mends(r: ExitRow): boolean {
		return r.key.unread === undefined && this.unread.has(r.key.l2TxHash)
	}
	/** `r`, now written to the rows read since. */
	add(r: ExitRow): void {
		const tx = r.key.l2TxHash
		if (this.hides(r)) return
		if (r.key.unread) {
			this.unread.set(tx, (this.unread.get(tx) ?? 0) + 1)
			this.size++
			return
		}
		this.read.add(tx)
		this.size += 1 - (this.unread.get(tx) ?? 0)
		this.unread.delete(tx)
	}
}

/**
 * The listing of each `readSoFar` query that started last. Only it writes there and empties it: a Refresh that joins a
 * running listing first hears all it reported, and a listing that starts as the last one ends keeps that one's rows
 * until it ends well itself.
 */
const latest = new WeakMap<object, object>()

/**
 * A listing of `p`. It writes to `readSoFar` the rows the screen does not show yet, in three kinds that each write the
 * first `AT_ONCE` rows as they come and after them those waiting once they reach half of the rows on the screen: rows
 * read now, as the first reads take the oldest and then the largest exits; read rows that take the place of unread ones;
 * and rows kept from an earlier listing. So a long list is copied a number of times that grows with its length's
 * logarithm, and neither of the last two holds back the first. Once it ends well and the list takes its rows, it
 * empties `readSoFar` unless another listing started since or Forget this device cleared it. A listing whose fetch a
 * Refresh cancelled ends with rows the list never takes, as while the Refresh waits for the network.
 */
function listing(client: QueryClient, source: DataSource, p: Address): Promise<ExitRow[]> {
	const { queryKey } = readSoFar(p)
	const cache = client.getQueryCache()
	if (!cache.find({ queryKey, exact: true })) client.setQueryData(queryKey, NONE)
	const own = cache.find({ queryKey, exact: true }) as object
	const me = {}
	latest.set(own, me)
	const last = () => cache.find({ queryKey, exact: true }) === own && latest.get(own) === me
	const list = cache.find({ queryKey: ["exits", p], exact: true })
	const taken = list?.state.dataUpdateCount
	const listTook = () => list !== undefined && list.state.dataUpdateCount !== taken
	const shownList = () => client.getQueryData<readonly ExitRow[]>(["exits", p]) ?? []
	const since = () => client.getQueryData(queryKey) ?? NONE
	const screen = new Screen(shownList(), since())
	const known = new Set([...shownList(), ...since()].map(exitKey))
	const batches = { read: new Batch(), mended: new Batch(), kept: new Batch() }
	let waiting: ExitRow[] = []
	const write = () => {
		for (const r of waiting) screen.add(r)
		client.setQueryData(queryKey, [...since(), ...waiting])
		waiting = []
		for (const b of Object.values(batches)) b.flush()
	}
	const kind = (r: ExitRow, kept: boolean) => (kept ? "kept" : screen.mends(r) ? "mended" : "read")
	const hear = (rows: readonly ExitRow[], kept: boolean) => {
		if (!last()) return
		for (const r of newRows(known, rows)) {
			if (screen.hides(r)) continue
			waiting.push(r)
			batches[kind(r, kept)].waiting++
		}
		if (Object.values(batches).some((b) => b.due(screen.size))) write()
	}
	return source.exits.tickets(p, hear).then((rows) => {
		// The list takes `rows` in the microtasks after this resolves; emptying `readSoFar` a task later takes the screen
		// from the rows shown straight to the new list, never through the old list alone.
		setTimeout(() => {
			if (last() && listTook() && since().length > 0) client.setQueryData(queryKey, NONE)
		}, 0)
		return rows
	})
}

/**
 * One list per payee, so a payee that cannot be read hides only its own exits. A payee's rows are its last complete
 * list and the rows read since, where a transaction's read rows take the place of its unread ones either way; a row
 * the last list shows stays until a listing ends without it, and a listing that fails leaves the last list.
 */
export function useExits(source: DataSource, payees: readonly Address[]) {
	const client = useQueryClient()
	const soFar = useQueries({ queries: payees.map(readSoFar) })
	return useQueries({
		queries: payees.map((p) => ({
			queryKey: ["exits", p],
			queryFn: () => listing(client, source, p),
		})),
		combine: (lists) => {
			const rows = new Map<string, ExitRow>()
			for (const [i, l] of lists.entries()) shownRows(rows, l.data ?? [], soFar[i]?.data ?? [])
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
