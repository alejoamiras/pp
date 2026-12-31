// @vitest-environment jsdom
import { focusManager, onlineManager, QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, describe, expect, test, vi } from "vitest"
import { withRoot } from "../test-utils/record"
import { AllowListError, StatusLimitReached } from "../data/errors"
import { createFixtureSource } from "../data/fixtures"
import { labelStateOf } from "../features/balances/label-state"
import type { BridgeClient, ExitTicket as CoreExitTicket, TicketEvent } from "@pp/bridge-core"
import { NO_HUB_TEE } from "@pp/bridge-spec/aztec/hub-address"
import { stackExits } from "../data/adapters/exits"
import { joinedReports } from "../data/read-limiter"
import type { AllowListView, ExitRow, ListLoad, RequestStatus } from "../data/ports"
import type { DataSource } from "../data/source"
import type { LabelCheck } from "../data/stack-types"
import {
	ALLOW_LIST_KEY,
	ASP_RECORD_KEY,
	refreshAfterTx,
	refreshAll,
	useAllowList,
	useAspRecord,
	useExits,
	useLabelCheck,
	useListLoads,
	useRequestStatus,
} from "./queries"

afterEach(() => {
	cleanup()
	focusManager.setFocused(undefined)
	onlineManager.setOnline(true)
	vi.restoreAllMocks()
})

test.each(["poolSize", "birthSize"] as const)(
	"a record with the same roots and times but another %s is checked again, never shown the old list's state",
	async (length) => {
		const { source: base } = createFixtureSource(null)
		const first = await base.allowList.current()
		const check = vi.fn(
			async (view: AllowListView): Promise<LabelCheck> =>
				view.record[length] === first.record[length]
					? { state: "ACTIVE", path: { index: 0, depth: 0, siblings: [] } }
					: { state: "ABSENT" },
		)
		const source = { ...base, allowList: { ...base.allowList, check } }
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
		const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
		const longer: AllowListView = { ...first, record: { ...first.record, [length]: first.record[length] + 1n } }
		const { result, rerender } = renderHook(({ view }) => useLabelCheck(source, view, 5n), {
			wrapper,
			initialProps: { view: first },
		})
		await waitFor(() => expect(result.current.data?.state).toBe("ACTIVE"))
		rerender({ view: longer })
		await waitFor(() => expect(result.current.data?.state).toBe("ABSENT"))
		expect(check).toHaveBeenCalledTimes(2)
	},
)

describe("a new block or a re-post of the same lists", () => {
	const ROOT_TIME = 10_000n
	const at = (nowSec: bigint, poolRoot = 7n, rootTime = ROOT_TIME): AllowListView => ({
		record: withRoot({ sequence: rootTime, poolRoot, birthRoot: 0n, l1Block: 1n, rootTime, poolSize: 1n, birthSize: 0n }),
		nowSec,
	})
	const ACTIVE: LabelCheck = { state: "ACTIVE", path: { index: 0, depth: 0, siblings: [] } }

	/** The hook over a check that answers or fails only when the test says, one call per check. */
	function mount(view: AllowListView) {
		const calls: { answer(c: LabelCheck): void; fail(e: unknown): void }[] = []
		const check = (_view: AllowListView) => new Promise<LabelCheck>((answer, fail) => calls.push({ answer, fail }))
		const { source: base } = createFixtureSource(null)
		const source = { ...base, allowList: { ...base.allowList, check } }
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
		const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
		const hook = renderHook(({ view }) => useLabelCheck(source, view, 5n), { wrapper, initialProps: { view } })
		return { calls, ...hook }
	}

	// No record ages out, so the same lists give the same answer at any block, under any sequence.
	test.each<[string, LabelCheck]>([
		["an active label", ACTIVE],
		["an absent label", { state: "ABSENT" }],
		["a snapshot missing the roots", { state: "STALE_ROOT" }],
	])("%s keeps its answer, checking nothing again", async (_, first) => {
		const { calls, result, rerender } = mount(at(ROOT_TIME))
		await waitFor(() => expect(calls).toHaveLength(1))
		act(() => calls[0]?.answer(first))
		await waitFor(() => expect(result.current.data).toEqual(first))
		for (const view of [at(ROOT_TIME + 72n), at(ROOT_TIME + 10n ** 6n), at(ROOT_TIME + 360n, 7n, ROOT_TIME + 360n)]) {
			rerender({ view })
			expect(result.current.data).toEqual(first)
		}
		expect(calls).toHaveLength(1)
	})

	test("an active label shows nothing under other lists until their own check answers", async () => {
		const { calls, result, rerender } = mount(at(ROOT_TIME))
		await waitFor(() => expect(calls).toHaveLength(1))
		act(() => calls[0]?.answer(ACTIVE))
		await waitFor(() => expect(result.current.data).toEqual(ACTIVE))
		rerender({ view: at(ROOT_TIME + 72n, 8n) })
		await waitFor(() => expect(calls).toHaveLength(2))
		expect(result.current.data).toBeUndefined()
		act(() => calls[1]?.answer({ state: "ABSENT" }))
		await waitFor(() => expect(result.current.data).toEqual({ state: "ABSENT" }))
	})

	// A Cancel holds the list: the row reads the failure, and the earlier answer may not stand in for it.
	test("an active label whose refetch was cancelled reads the failure, at the next block too", async () => {
		const { calls, result, rerender } = mount(at(ROOT_TIME))
		await waitFor(() => expect(calls).toHaveLength(1))
		act(() => calls[0]?.answer(ACTIVE))
		await waitFor(() => expect(result.current.data).toEqual(ACTIVE))
		void result.current.refetch()
		await waitFor(() => expect(calls).toHaveLength(2))
		act(() => calls[1]?.fail(new AllowListError("LIST_CANCELLED")))
		await waitFor(() => expect(result.current.error).toMatchObject({ code: "LIST_CANCELLED" }))
		rerender({ view: at(ROOT_TIME + 72n) })
		expect(labelStateOf(result.current)).toMatchObject({ state: null, failure: { code: "LIST_CANCELLED" } })
		expect(calls).toHaveLength(2)
	})
})

test("a registry never posted that is then reset at the same time is checked again, so its rows say which", async () => {
	const { source } = createFixtureSource(null)
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
	const none = { root: 0n, priorRoot: 0n, poolRoot: 0n, birthRoot: 0n, l1Block: 0n, rootTime: 0n, poolSize: 0n, birthSize: 0n }
	const at = (sequence: bigint): AllowListView => ({ record: { ...none, sequence }, nowSec: 1_000n })
	const { result, rerender } = renderHook(({ view }) => useLabelCheck(source, view, 5n), {
		wrapper,
		initialProps: { view: at(0n) },
	})
	await waitFor(() => expect(result.current.error).toMatchObject({ code: "LIST_NOT_POSTED" }))
	rerender({ view: at(1n) })
	await waitFor(() => expect(result.current.error).toMatchObject({ code: "LIST_RESETTING" }))
})

describe("a request's status", () => {
	/** The hook over `requestStatus`, on a client that polls every 20 ms and retries once by default, as the page's does. */
	function mount(requestStatus: () => Promise<RequestStatus>) {
		const source = { receipts: { requestStatus } } as unknown as DataSource
		const client = new QueryClient({
			defaultOptions: { queries: { retry: 1, retryDelay: 0, refetchInterval: 20, refetchOnWindowFocus: true } },
		})
		const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
		return { client, render: () => renderHook(() => useRequestStatus(source, 1n), { wrapper }) }
	}
	const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
	const WAITING: RequestStatus = { status: "waiting" }

	test("a paid request keeps polling while mounted and stops once unmounted", async () => {
		const requestStatus = vi.fn(async (): Promise<RequestStatus> => ({ status: "paid", amount: 1n, final: true }))
		const view = mount(requestStatus).render()
		await waitFor(() => expect(requestStatus.mock.calls.length).toBeGreaterThan(2))
		view.unmount()
		const reads = requestStatus.mock.calls.length
		await pause(100)
		expect(requestStatus).toHaveBeenCalledTimes(reads)
	})

	test("a failed poll is not retried and stays the error through a refresh, until a later poll answers", async () => {
		let reads = 0
		let answer = (_: RequestStatus) => {}
		const requestStatus = vi.fn(async (): Promise<RequestStatus> => {
			reads++
			if (reads === 1) return WAITING
			if (reads === 2) throw new Error("node down")
			return new Promise<RequestStatus>((resolve) => (answer = resolve))
		})
		const { client, render } = mount(requestStatus)
		const view = render()
		await waitFor(() => expect(view.result.current.isError).toBe(true))
		// What every transaction does to the page's reads, while the next poll is still out; its refetch never answers, so it is not awaited.
		act(() => void client.invalidateQueries())
		await pause(60)
		expect([view.result.current.isError, view.result.current.data]).toEqual([true, WAITING])
		act(() => answer(WAITING))
		await waitFor(() => expect(view.result.current.isError).toBe(false))
	})

	test("a poll stopped at its page limit is polled again, and the next answer replaces the failure", async () => {
		let reads = 0
		const requestStatus = vi.fn(async (): Promise<RequestStatus> => {
			reads++
			if (reads === 1) throw new StatusLimitReached()
			return WAITING
		})
		const view = mount(requestStatus).render()
		await waitFor(() => expect(view.result.current.data).toEqual(WAITING))
		expect(requestStatus.mock.calls.length).toBeGreaterThanOrEqual(2)
	})
})

describe("the ASP record's background read", () => {
	/** The read's interval as the query computes it now. */
	const intervalOf = (client: QueryClient) => {
		const q = client.getQueryCache().find({ queryKey: [ASP_RECORD_KEY] })
		const every = q?.observers[0]?.options.refetchInterval
		return typeof every === "function" && q ? every(q as never) : every
	}

	// Fails if a send's refresh reads the bot, which would tell whoever runs it when each send ended, or if the read runs
	// at another interval than the one its answer names, or, failing, at none the page's poll does not bound.
	test("reads at the interval its answer names, never on a send's refresh, and at the page's poll while it fails", async () => {
		const { source: base } = createFixtureSource(null)
		const read = vi.fn(async () => ({ everyMs: 60_000 }))
		const other = vi.fn(async () => 1)
		const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: 6_000 } } })
		const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
		const { result } = renderHook(
			() => {
				useQuery({ queryKey: ["other"], queryFn: other })
				return useAspRecord({ ...base, aspRecord: { read } }, true)
			},
			{ wrapper },
		)
		await waitFor(() => expect(result.current.data).toEqual({ everyMs: 60_000 }))
		expect(intervalOf(client)).toBe(60_000)
		await refreshAfterTx(client)
		expect([read.mock.calls.length, other.mock.calls.length]).toEqual([1, 2])

		const failing = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: 6_000 } } })
		const failingWrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={failing}>{children}</QueryClientProvider>
		)
		const refused = renderHook(() => useAspRecord({ ...base, aspRecord: { read: () => Promise.reject(new Error("refused")) } }, true), {
			wrapper: failingWrapper,
		})
		await waitFor(() => expect(refused.result.current.isError).toBe(true))
		expect(intervalOf(failing)).toBe(6_000)
	})

	/** The read over `read`, under the page's own defaults (`AppRoot`), with an Aztec wallet connected unless `connected`. */
	function mountRecord(read: () => Promise<{ everyMs: number }>, connected = true) {
		const { source: base } = createFixtureSource(null)
		const client = new QueryClient({ defaultOptions: { queries: { retry: 1, refetchInterval: 6_000, refetchOnWindowFocus: true } } })
		const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
		return renderHook(({ on }) => useAspRecord({ ...base, aspRecord: { read } }, on), { wrapper, initialProps: { on: connected } })
	}

	// Fails if when the bot is read follows what the user does: a read when the tab shows again, or reads that pause while
	// it is hidden, would tell whoever runs the bot when the page is looked at, a wallet's approval in another window included.
	test("reads at the same pace while the tab is hidden, and nothing when it shows again", async () => {
		const read = vi.fn(async () => ({ everyMs: 20 }))
		const { result } = mountRecord(read)
		await waitFor(() => expect(result.current.data).toBeDefined())
		act(() => focusManager.setFocused(false))
		const hidden = read.mock.calls.length
		await waitFor(() => expect(read.mock.calls.length).toBeGreaterThanOrEqual(hidden + 2))

		const slow = vi.fn(async () => ({ everyMs: 60_000 }))
		const shown = mountRecord(slow)
		await waitFor(() => expect(shown.result.current.data).toBeDefined())
		act(() => focusManager.setFocused(false))
		act(() => focusManager.setFocused(true))
		act(() => onlineManager.setOnline(false))
		act(() => onlineManager.setOnline(true))
		await new Promise((r) => setTimeout(r, 30))
		expect(slow).toHaveBeenCalledTimes(1)
	})

	// Fails if a page with no Aztec wallet connected reads the record: on a signer build the read loads the sealer, and with
	// it the session code, for every visitor; or if a disconnect leaves the reads running.
	test("reads nothing without an Aztec wallet connected, and stops at a disconnect", async () => {
		const read = vi.fn(async () => ({ everyMs: 20 }))
		const { result, rerender } = mountRecord(read, false)
		await new Promise((r) => setTimeout(r, 50))
		expect(read).not.toHaveBeenCalled()
		rerender({ on: true })
		await waitFor(() => expect(result.current.data).toBeDefined())
		rerender({ on: false })
		const at = read.mock.calls.length
		await new Promise((r) => setTimeout(r, 60))
		expect(read).toHaveBeenCalledTimes(at)
	})
})

// Fails if when the posted lists are read follows what the user does: a read when the tab shows again, or reads that
// pause while it is hidden, would show whoever serves them when the page is looked at.
test("reads the posted lists and checks labels at the page's poll while the tab is hidden, and neither when it shows again", async () => {
	const { source: base } = createFixtureSource(null)
	const current = vi.fn(() => base.allowList.current())
	const check = vi.fn(async (): Promise<LabelCheck> => {
		throw new AllowListError("LIST_UNAVAILABLE")
	})
	const source = { ...base, allowList: { ...base.allowList, current, check } }
	const mount = (poll: number) => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: 1, refetchInterval: poll, refetchOnWindowFocus: true } } })
		const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
		return renderHook(() => useLabelCheck(source, useAllowList(source, true).data, 5n), { wrapper })
	}
	const hidden = mount(20)
	await waitFor(() => expect(hidden.result.current.isError).toBe(true))
	act(() => focusManager.setFocused(false))
	const at = [current.mock.calls.length, check.mock.calls.length]
	await waitFor(() => {
		expect(current.mock.calls.length).toBeGreaterThanOrEqual((at[0] ?? 0) + 2)
		expect(check.mock.calls.length).toBeGreaterThanOrEqual((at[1] ?? 0) + 2)
	})
	hidden.unmount()
	current.mockClear()
	check.mockClear()
	const shown = mount(60_000)
	await waitFor(() => expect(shown.result.current.isError).toBe(true))
	act(() => focusManager.setFocused(false))
	act(() => focusManager.setFocused(true))
	await new Promise((r) => setTimeout(r, 30))
	expect([current.mock.calls.length, check.mock.calls.length]).toEqual([1, 1])
})

describe("the allow list's background load", () => {
	/** The load over `load`, under the page's own defaults at a `poll` of its own, with an Aztec wallet connected unless `connected`. */
	function mountLoads(load: () => Promise<ListLoad>, connected: boolean, poll: number, forget = () => {}) {
		const { source: base } = createFixtureSource(null)
		const source = { ...base, allowList: { ...base.allowList, load, forget } }
		const client = new QueryClient({ defaultOptions: { queries: { retry: 1, refetchInterval: poll, refetchOnWindowFocus: true } } })
		const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
		return { client, ...renderHook(({ on }) => useListLoads(source, on), { wrapper, initialProps: { on: connected } }) }
	}

	// Fails if when the list server is asked follows what the user does: a load when the tab shows again, on a Refresh or
	// after a send, or loads that pause while the tab is hidden, would show whoever runs it when the page is used.
	test("loads at the page's poll while the tab is hidden, and never when it shows again, on a Refresh or after a send", async () => {
		const load = vi.fn(async () => ({ ended: Promise.resolve(false) }))
		const hidden = mountLoads(load, true, 20)
		await waitFor(() => expect(load).toHaveBeenCalled())
		act(() => focusManager.setFocused(false))
		const at = load.mock.calls.length
		await waitFor(() => expect(load.mock.calls.length).toBeGreaterThanOrEqual(at + 2))
		hidden.unmount()
		load.mockClear()
		const shown = mountLoads(load, true, 60_000)
		await waitFor(() => expect(load).toHaveBeenCalledTimes(1))
		act(() => focusManager.setFocused(false))
		act(() => focusManager.setFocused(true))
		await refreshAll(shown.client)
		await refreshAfterTx(shown.client)
		await new Promise((r) => setTimeout(r, 30))
		expect(load).toHaveBeenCalledTimes(1)
	})

	// Fails if a network coming back starts a load, which would show whoever runs the list server when the device came
	// online, or if a disconnect leaves the snapshot in memory.
	test("a network that comes back starts no load, and a disconnect forgets what is loaded", async () => {
		const load = vi.fn(async () => ({ ended: Promise.resolve(false) }))
		const forget = vi.fn()
		const { rerender } = mountLoads(load, true, 60_000, forget)
		await waitFor(() => expect(load).toHaveBeenCalledTimes(1))
		act(() => onlineManager.setOnline(false))
		act(() => onlineManager.setOnline(true))
		await new Promise((r) => setTimeout(r, 30))
		expect([load.mock.calls.length, forget.mock.calls.length]).toEqual([1, 0])
		rerender({ on: false })
		expect(forget).toHaveBeenCalledOnce()
	})

	test("loads nothing without an Aztec wallet connected, and a load that changed the lists has the labels checked again", async () => {
		const load = vi.fn(async () => ({ ended: Promise.resolve(true) }))
		const { client, rerender } = mountLoads(load, false, 60_000)
		await new Promise((r) => setTimeout(r, 30))
		expect(load).not.toHaveBeenCalled()
		const invalidate = vi.spyOn(client, "invalidateQueries")
		rerender({ on: true })
		await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: [ALLOW_LIST_KEY] }))
		expect(load).toHaveBeenCalledTimes(1)
	})
})

// Fails if the refresh after a send reads the posted lists or checks a label: the allow list's reads keep the page's
// poll, so none of them follows when the send ended.
test("a send's refresh reads no list and checks no label, under lists posted meanwhile too", async () => {
	const { source: base } = createFixtureSource(null)
	const first = await base.allowList.current()
	let posted = first
	const current = vi.fn(async () => posted)
	const check = vi.fn(async (): Promise<LabelCheck> => ({ state: "ABSENT" }))
	const other = vi.fn(async () => 1)
	const source = { ...base, allowList: { ...base.allowList, current, check } }
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
	const { result } = renderHook(
		() => {
			useQuery({ queryKey: ["other"], queryFn: other })
			return useLabelCheck(source, useAllowList(source, true).data, 5n)
		},
		{ wrapper },
	)
	await waitFor(() => expect(result.current.data).toEqual({ state: "ABSENT" }))
	posted = { ...first, record: { ...first.record, poolRoot: first.record.poolRoot + 1n } }
	await refreshAfterTx(client)
	await new Promise((r) => setTimeout(r, 0))
	expect([current.mock.calls.length, check.mock.calls.length, other.mock.calls.length]).toEqual([1, 1, 2])
})

test("a label's earlier state gives way once the lists it came from are not loaded, and stays through an unavailable list", () => {
	const data: LabelCheck = { state: "ACTIVE", path: { index: 0, depth: 0, siblings: [] } }
	const after = (code: "LIST_LOADING" | "LIST_UNAVAILABLE") => labelStateOf({ data, error: new AllowListError(code), isError: true })
	expect(after("LIST_LOADING")).toMatchObject({ state: null, view: { text: "Loading the allow list" } })
	expect(after("LIST_UNAVAILABLE")).toMatchObject({ state: "ACTIVE" })
})

describe("a payee's exits", () => {
	const PAYEE = "0x00000000000000000000000000000000000000a1"
	const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`
	const row = (n: number, unread = false) =>
		({
			key: { deployment: "d", l2TxHash: hash(n), messageIndexInTx: 0, ...(unread ? { unread: PAYEE } : {}) },
			ticket: null,
		}) as unknown as ExitRow
	const rows = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => row(from + i))

	/** `useExits` over a fake listing: each call's `report`, `end` and `fail`, in order. */
	function listed() {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
		const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
		type Call = { report: (rows: readonly ExitRow[], kept?: boolean) => void; end: (rows: ExitRow[]) => void; fail: (e: Error) => void }
		const calls: Call[] = []
		const tickets = vi.fn(
			(_p: string, onRows?: (rows: readonly ExitRow[], kept: boolean) => void) =>
				new Promise<ExitRow[]>((end, fail) => calls.push({ report: (rows, kept = false) => onRows?.(rows, kept), end, fail })),
		)
		const writes = vi.spyOn(client, "setQueryData")
		const { result, rerender } = renderHook(() => useExits({ exits: { tickets } } as unknown as DataSource, [PAYEE]), { wrapper })
		const shown = () => result.current.rows.map((v) => v.key.l2TxHash)
		const again = async () => {
			const before = calls.length
			void client.refetchQueries({ queryKey: ["exits", PAYEE], exact: true })
			await waitFor(() => expect(calls).toHaveLength(before + 1))
		}
		const ended = async (call: number, list: ExitRow[]) => {
			await act(async () => calls[call]?.end(list))
			await waitFor(() => expect(result.current.pending).toBe(false))
		}
		const soFarWrites = () => writes.mock.calls.filter(([key]) => (key as unknown[])[2] === "read so far").length
		return { client, calls, result, rerender, shown, again, ended, soFarWrites }
	}

	test("show a later listing's new row after a listing that read nothing new", async () => {
		const { calls, shown, again, ended } = listed()
		await waitFor(() => expect(calls).toHaveLength(1))
		await ended(0, [row(1)])
		await again()
		await act(async () => calls[1]?.end([row(1)]))
		await again()
		act(() => calls[2]?.report([row(2)]))
		await waitFor(() => expect(shown()).toEqual([hash(1), hash(2)]))
	})

	test("drop a row that a listing streamed once a later one ends without it", async () => {
		const { calls, shown, again, ended } = listed()
		await waitFor(() => expect(calls).toHaveLength(1))
		await ended(0, [row(1)])
		await again()
		act(() => calls[1]?.report([row(2)]))
		await waitFor(() => expect(shown()).toEqual([hash(1), hash(2)]))
		await act(async () => calls[1]?.end([row(1), row(2)]))
		await again()
		await act(async () => calls[2]?.end([row(1)]))
		await waitFor(() => expect(shown()).toEqual([hash(1)]))
	})

	test("stream the listing that starts after Forget this device, though one from before ends first", async () => {
		const { client, calls, rerender, shown } = listed()
		await waitFor(() => expect(calls).toHaveLength(1))
		// As Forget this device does; the screen shows again and lists anew.
		act(() => client.clear())
		rerender()
		await waitFor(() => expect(calls).toHaveLength(2))
		await act(async () => calls[0]?.end([row(1)]))
		act(() => calls[1]?.report([row(2)]))
		await waitFor(() => expect(shown()).toEqual([hash(2)]))
	})

	test("show one row for a transaction a failed listing left unread and a later one read", async () => {
		const { calls, result, shown, again, ended } = listed()
		await waitFor(() => expect(calls).toHaveLength(1))
		await ended(0, [row(1)])
		await again()
		act(() => calls[1]?.report([row(9, true)]))
		await waitFor(() => expect(shown()).toEqual([hash(1), hash(9)]))
		await act(async () => calls[1]?.fail(new Error("unreachable")))
		await waitFor(() => expect(result.current.failed).toHaveLength(1))
		await again()
		act(() => calls[2]?.report([row(9)]))
		await waitFor(() => expect(result.current.rows.filter((v) => v.key.l2TxHash === hash(9))).toEqual([row(9)]))
	})

	test("show every listing's rows as they are read, over the last complete list: a row it no longer lists stays until one ends well, and one that fails leaves the list", async () => {
		const { calls, result, shown, again, ended } = listed()
		await waitFor(() => expect(calls).toHaveLength(1))
		act(() => calls[0]?.report([row(2)]))
		await waitFor(() => expect(shown()).toEqual([hash(2)]))
		expect(result.current.pending).toBe(true)
		await ended(0, [row(1), row(2)])
		expect(shown()).toEqual([hash(1), hash(2)])
		await again()
		act(() => calls[1]?.report([row(3)]))
		await waitFor(() => expect(shown()).toEqual([hash(1), hash(2), hash(3)]))
		await ended(1, [row(2), row(3)])
		expect(shown()).toEqual([hash(2), hash(3)])
		await again()
		act(() => calls[2]?.report([row(4)]))
		await waitFor(() => expect(shown()).toEqual([hash(2), hash(3), hash(4)]))
		await act(async () => calls[2]?.fail(new Error("unreachable")))
		await waitFor(() => expect(result.current.failed).toHaveLength(1))
		expect(shown()).toEqual([hash(2), hash(3), hash(4)])
		await again()
		act(() => calls[3]?.report([row(5)]))
		await waitFor(() => expect(shown()).toEqual([hash(2), hash(3), hash(4), hash(5)]))
		await act(async () => calls[3]?.end([row(3), row(5)]))
		await waitFor(() => expect(shown()).toEqual([hash(3), hash(5)]))
		expect(result.current.failed).toEqual([])
	})

	test("keep a transaction's read row while a later read of it fails, until that listing ends", async () => {
		const { calls, result, shown, again, ended } = listed()
		await waitFor(() => expect(calls).toHaveLength(1))
		await ended(0, [row(9)])
		await again()
		act(() => {
			calls[1]?.report([row(9, true)])
			calls[1]?.report([row(10)])
		})
		await waitFor(() => expect(shown()).toEqual([hash(9), hash(10)]))
		expect(result.current.rows[0]).toEqual(row(9))
		await act(async () => calls[1]?.end([row(9, true), row(10)]))
		await waitFor(() => expect(result.current.rows[0]).toEqual(row(9, true)))
	})

	test.each([
		["a row it reads before then", true],
		["a row a failed listing left, read after", false],
	])("show %s, for a listing that starts before the last one's rows go", async (_, early) => {
		const { client, calls, shown, again, ended } = listed()
		await waitFor(() => expect(calls).toHaveLength(1))
		await ended(0, [row(1)])
		await again()
		act(() => calls[1]?.report([row(5)]))
		await waitFor(() => expect(shown()).toEqual([hash(1), hash(5)]))
		await act(async () => calls[1]?.fail(new Error("unreachable")))
		await again()
		await act(async () => {
			calls[2]?.end([row(1)])
			// The list takes the rows within these microtasks, and the next listing starts before the next task.
			for (let i = 0; i < 20; i++) await Promise.resolve()
			expect([client.getQueryData(["exits", PAYEE]), client.getQueryData(["exits", PAYEE, "read so far"])]).toEqual([
				[row(1)],
				[row(5)],
			])
			void client.refetchQueries({ queryKey: ["exits", PAYEE], exact: true })
			expect(calls).toHaveLength(4)
			if (early) calls[3]?.report([row(3)])
		})
		await new Promise((ok) => setTimeout(ok, 10))
		if (!early) act(() => calls[3]?.report([row(5)]))
		await waitFor(() => expect(shown()).toContain(hash(early ? 3 : 5)))
	})

	test("keep a listing's rows when a Refresh offline sets its list aside, until the next listing ends", async () => {
		const { client, calls, shown, ended } = listed()
		await waitFor(() => expect(calls).toHaveLength(1))
		await ended(0, [row(1)])
		void client.refetchQueries({ queryKey: ["exits", PAYEE], exact: true })
		await waitFor(() => expect(calls).toHaveLength(2))
		act(() => calls[1]?.report([row(2)]))
		await waitFor(() => expect(shown()).toEqual([hash(1), hash(2)]))
		act(() => onlineManager.setOnline(false))
		// The Refresh waits for the network, and the listing it replaced ends: its list is not the one shown.
		void client.refetchQueries({ queryKey: ["exits", PAYEE], exact: true })
		await act(async () => calls[1]?.end([row(1), row(2)]))
		await new Promise((ok) => setTimeout(ok, 10))
		expect([calls.length, client.getQueryData(["exits", PAYEE]), shown()]).toEqual([2, [row(1)], [hash(1), hash(2)]])
		act(() => onlineManager.setOnline(true))
		await waitFor(() => expect(calls).toHaveLength(3))
		await ended(2, [row(1), row(2)])
		await waitFor(() => expect(client.getQueryData(["exits", PAYEE, "read so far"])).toEqual([]))
		expect(shown()).toEqual([hash(1), hash(2)])
	})

	test("write nothing for failed reads of transactions shown read, and keep the first rows at once for new exits", async () => {
		const { calls, shown, again, ended, soFarWrites } = listed()
		await waitFor(() => expect(calls).toHaveLength(1))
		await ended(0, rows(0, 8))
		await again()
		act(() => {
			for (let i = 0; i < 8; i++) calls[1]?.report([row(i, true)])
		})
		expect(soFarWrites()).toBe(0)
		act(() => calls[1]?.report([row(100)]))
		await waitFor(() => expect(shown()).toContain(hash(100)))
	})

	test("weigh the batches against the rows the screen shows, not the unread rows that read ones replace", async () => {
		const { calls, shown, again, ended } = listed()
		await waitFor(() => expect(calls).toHaveLength(1))
		await ended(
			0,
			Array.from({ length: 1_000 }, (_, i) => row(i, true)),
		)
		await again()
		act(() => {
			for (const r of rows(0, 1_000 + 8 + 504)) calls[1]?.report([r])
		})
		await waitFor(() => expect(shown()).toHaveLength(1_512))
	})

	test("show kept rows at once on a screen that shows none, while every read waits", async () => {
		const { calls, shown } = listed()
		await waitFor(() => expect(calls).toHaveLength(1))
		act(() => calls[0]?.report([row(1)], true))
		await waitFor(() => expect(shown()).toEqual([hash(1)]))
	})

	test("write a later listing's rows once when a Refresh joins it", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
		const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
		type Heard = { rows: readonly ExitRow[]; kept: boolean }
		const runs: { report: (heard: readonly Heard[]) => void; end: (rows: ExitRow[]) => void }[] = []
		// As the adapter does: a call while a listing runs joins it and first hears what it reported.
		const joined = joinedReports<string, Heard, ExitRow[]>(
			(p) => p,
			(_p, report) => new Promise<ExitRow[]>((end) => runs.push({ report, end })),
		)
		const tickets = vi.fn((p: string, onRows?: (rows: readonly ExitRow[], kept: boolean) => void) =>
			joined(
				p,
				onRows &&
					((heard) => {
						for (const h of heard) onRows(h.rows, h.kept)
					}),
			),
		)
		const writes = vi.spyOn(client, "setQueryData")
		const { result } = renderHook(() => useExits({ exits: { tickets } } as unknown as DataSource, [PAYEE]), { wrapper })
		const shown = () => result.current.rows.map((v) => v.key.l2TxHash)
		await waitFor(() => expect(runs).toHaveLength(1))
		await act(async () => runs[0]?.end([row(1)]))
		await waitFor(() => expect(result.current.pending).toBe(false))
		void client.refetchQueries({ queryKey: ["exits", PAYEE], exact: true })
		await waitFor(() => expect(runs).toHaveLength(2))
		act(() => runs[1]?.report([{ rows: [row(2)], kept: false }]))
		await waitFor(() => expect(shown()).toEqual([hash(1), hash(2)]))
		void client.invalidateQueries({ queryKey: ["exits"] })
		await waitFor(() => expect(tickets).toHaveBeenCalledTimes(3))
		act(() => runs[1]?.report([{ rows: [row(3)], kept: false }]))
		await waitFor(() => expect(shown()).toEqual([hash(1), hash(2), hash(3)]))
		expect(client.getQueryData(["exits", PAYEE, "read so far"])).toEqual([row(2), row(3)])
		const soFarWrites = () => writes.mock.calls.filter(([key]) => (key as unknown[])[2] === "read so far").length
		expect(soFarWrites()).toBe(2)
		// Past the first eight, the rows go out in batches as one listing's do.
		act(() => {
			for (const r of rows(4, 21)) runs[1]?.report([{ rows: [r], kept: false }])
		})
		expect(client.getQueryData(["exits", PAYEE, "read so far"])).toEqual(rows(2, 16))
		expect(soFarWrites()).toBe(10)
		await act(async () => runs[1]?.end(rows(1, 21)))
		await waitFor(() => expect(shown()).toEqual(rows(1, 21).map((r) => r.key.l2TxHash)))
		expect(runs).toHaveLength(2)
	})

	test.each([
		["an empty list", 0],
		["a list of 1,000 rows", 1_000],
	])("show a later listing's new row while another of its reads waits, over %s", async (_, before) => {
		const { calls, shown, again, ended } = listed()
		await waitFor(() => expect(calls).toHaveLength(1))
		await ended(0, rows(0, before))
		await again()
		act(() => {
			for (const r of rows(0, before)) calls[1]?.report([r])
			calls[1]?.report([row(before)])
		})
		await waitFor(() => expect(shown()).toHaveLength(before + 1))
		expect(shown().at(-1)).toBe(hash(before))
	})

	test("never hold a read row back behind kept ones, and show a read row in place of its transaction's unread one", async () => {
		const { calls, result, shown, again, ended } = listed()
		await waitFor(() => expect(calls).toHaveLength(1))
		act(() => {
			for (const r of rows(0, 1_000)) calls[0]?.report([r], true)
			calls[0]?.report([row(5_000)])
		})
		await waitFor(() => expect(shown()).toHaveLength(1_001))
		await ended(0, [...rows(0, 3), row(9, true)])
		await again()
		// Eight new rows show at once; the ninth waits, until a read of the transaction shown unread comes.
		act(() => {
			for (const r of rows(10, 19)) calls[1]?.report([r])
		})
		await waitFor(() => expect(shown()).toContain(hash(17)))
		expect(shown()).not.toContain(hash(18))
		act(() => calls[1]?.report([row(9)]))
		await waitFor(() => expect(shown()).toContain(hash(18)))
		expect(result.current.rows.filter((v) => v.key.l2TxHash === hash(9))).toEqual([row(9)])
	})

	test.each([
		["a first listing", 0, 25, 8_091],
		["a later listing over 1,000 rows", 1_000, 13, 6_655],
	])(
		"write the new rows of %s: each of the first eight at once, then once those waiting reach half of the rows on the screen: 10,000 in %i writes, all of them at the end",
		async (_, before, count, last) => {
			const { calls, result, shown, again, ended, soFarWrites } = listed()
			await waitFor(() => expect(calls).toHaveLength(1))
			const call = before === 0 ? 0 : 1
			if (call === 1) {
				await ended(0, rows(100_000, 100_000 + before))
				await again()
			}
			for (let i = 0; i < 8; i++) {
				act(() => calls[call]?.report([row(i)]))
				await waitFor(() => expect(shown()).toHaveLength(before + i + 1))
			}
			act(() => {
				for (let i = 8; i < 10_000; i++) calls[call]?.report([row(i)])
			})
			expect(soFarWrites()).toBe(count)
			await waitFor(() => expect(shown()).toHaveLength(before + last))
			await ended(call, rows(0, 10_000))
			expect(result.current.rows).toHaveLength(10_000)
		},
	)

	test("keep a first listing's rows while the screen is away, and empty them once it ends", async () => {
		// A gcTime of 0 collects a query that nothing observes or fetches on the next turn.
		const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
		const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
		const PAYEE = "0x00000000000000000000000000000000000000a1"
		const row = (n: number) =>
			({
				key: { deployment: "d", l2TxHash: `0x${n.toString(16).padStart(64, "0")}`, messageIndexInTx: 0 },
				ticket: null,
			}) as unknown as ExitRow
		let report: (rows: readonly ExitRow[]) => void = () => {}
		let end: (rows: ExitRow[]) => void = () => {}
		const tickets = vi.fn((_p: string, onRows?: (rows: readonly ExitRow[]) => void) => {
			report = onRows ?? (() => {})
			return new Promise<ExitRow[]>((ok) => (end = ok))
		})
		const source = { exits: { tickets } } as unknown as DataSource
		const away = renderHook(() => useExits(source, [PAYEE]), { wrapper })
		await waitFor(() => expect(tickets).toHaveBeenCalledTimes(1))
		act(() => {
			report([row(0)])
			report([row(1)])
		})
		await waitFor(() => expect(away.result.current.rows).toHaveLength(2))
		away.unmount()
		await new Promise((ok) => setTimeout(ok, 10))
		const { result } = renderHook(() => useExits(source, [PAYEE]), { wrapper })
		expect(result.current.rows).toHaveLength(2)
		act(() => report([row(2)]))
		await waitFor(() => expect(result.current.rows).toHaveLength(3))
		await act(async () => end([row(0), row(1), row(2)]))
		await waitFor(() => expect(result.current.pending).toBe(false))
		expect(result.current.rows).toHaveLength(3)
		expect(tickets).toHaveBeenCalledTimes(1)
		expect(client.getQueryData(["exits", PAYEE, "read so far"])).toEqual([])
	})

	test("keep a first listing's rows through a Refresh; once this device is forgotten, show none of them and keep the next listing's", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
		const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
		const [PAYEE, TOKEN] = ["0x00000000000000000000000000000000000000a1", `0x${"09".repeat(32)}`] as const
		const tx = (i: number) => `0x${(i + 1).toString(16).padStart(64, "0")}` as const
		const event = (i: number): TicketEvent => ({
			body: { kind: "public", token: TOKEN, payee: PAYEE, amount: 5n },
			tx: tx(i),
			block: 3,
			blockHash: `0x${"03".repeat(32)}`,
			anchor: { number: 9, hash: `0x${"09".repeat(32)}` },
		})
		const held = new Map<string, () => void>()
		const bridge = {
			exitTicketEvents: vi
				.fn()
				.mockResolvedValueOnce({ events: [0, 1, 2].map(event), finalized: 0 })
				.mockResolvedValueOnce({ events: [3, 4].map(event), finalized: 0 })
				.mockImplementation(() => new Promise(() => {})),
			exitTicketsInTx: vi.fn(async (h: string, group: readonly TicketEvent[]) => {
				await new Promise<void>((ok) => held.set(h, ok))
				return group.map((e, i) => ({ ...e.body, l2TxHash: h, messageIndexInTx: i }) as CoreExitTicket)
			}),
		}
		const exits = stackExits({
			manifest: {} as never,
			deployment: { id: "d" },
			aztec: {
				deployment: { hub: TOKEN as never, token: TOKEN as never, chainId: 31337 },
				node: {} as never,
				current: () => null,
				hubTee: NO_HUB_TEE,
			},
			notes: async () => [],
			l1: { settleWallet: vi.fn() } as never,
			client: bridge as unknown as BridgeClient,
		})
		const { result, rerender } = renderHook(() => useExits({ exits } as unknown as DataSource, [PAYEE]), { wrapper })
		const shown = () => result.current.rows.map((v) => v.key.l2TxHash)
		await waitFor(() => expect(held.size).toBe(3))
		act(() => held.get(tx(0))?.())
		await waitFor(() => expect(shown()).toEqual([tx(0)]))
		void client.invalidateQueries({ queryKey: ["exits"] })
		act(() => held.get(tx(1))?.())
		await waitFor(() => expect(shown()).toEqual([tx(0), tx(1)]))
		expect(bridge.exitTicketEvents).toHaveBeenCalledTimes(1)
		// As "Forget this device" does: the cache is cleared, then the exits forget; the screen shows again later.
		act(() => {
			client.clear()
			exits.forget()
		})
		rerender()
		await waitFor(() => expect(held.has(tx(4))).toBe(true))
		act(() => held.get(tx(3))?.())
		await waitFor(() => expect(shown()).toEqual([tx(3)]))
		// The earlier listing ends while the new one still reads: none of its rows show, and the new one's stay.
		act(() => held.get(tx(2))?.())
		await new Promise((ok) => setTimeout(ok, 10))
		rerender()
		expect([shown(), result.current.pending]).toEqual([[tx(3)], true])
	})
})
