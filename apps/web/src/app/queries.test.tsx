// @vitest-environment jsdom
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { MAX_ROOT_AGE, SPEND_WINDOW } from "@pp/label-paths"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, describe, expect, test, vi } from "vitest"
import { withRoot } from "../test-utils/record"
import { AllowListError, StatusLimitReached } from "../data/errors"
import { createFixtureSource } from "../data/fixtures"
import { PROVING_BUDGET_SEC } from "../data/list-post"
import type { AllowListView, RequestStatus } from "../data/ports"
import type { DataSource } from "../data/source"
import type { LabelCheck } from "../data/stack-types"
import { useLabelCheck, useRequestStatus } from "./queries"

afterEach(() => {
	cleanup()
	focusManager.setFocused(undefined)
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
	const FRESH = ROOT_TIME
	/** The last anchor time a spend can still prove against the list in time. */
	const LAST_FRESH = ROOT_TIME + MAX_ROOT_AGE - SPEND_WINDOW - PROVING_BUDGET_SEC
	const EXPIRED = ROOT_TIME + MAX_ROOT_AGE
	const at = (nowSec: bigint, poolRoot = 7n, rootTime = ROOT_TIME): AllowListView => ({
		record: withRoot({ sequence: rootTime, poolRoot, birthRoot: 0n, l1Block: 1n, rootTime, poolSize: 1n, birthSize: 0n }),
		nowSec,
	})
	const ACTIVE: LabelCheck = { state: "ACTIVE", path: { index: 0, depth: 0, siblings: [] } }
	const AGE: LabelCheck = { state: "STALE_ROOT", reason: "age" }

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

	test.each<[string, LabelCheck, AllowListView, AllowListView, boolean]>([
		["an active label stays active", ACTIVE, at(FRESH), at(FRESH + 72n), true],
		[
			"an active label stays active up to the last second a spend can prove in time",
			ACTIVE,
			at(LAST_FRESH - 72n),
			at(LAST_FRESH),
			true,
		],
		[
			"an active label stays active across the bot's re-post of the same lists",
			ACTIVE,
			at(FRESH),
			at(FRESH + 360n, 7n, ROOT_TIME + 360n),
			true,
		],
		["an absent label stays absent", { state: "ABSENT" }, at(FRESH), at(FRESH + 72n), true],
		["a list too old stays too old", AGE, at(EXPIRED), at(EXPIRED + 72n), true],
		["a snapshot missing the roots stays stale", { state: "STALE_ROOT", reason: "snapshot" }, at(FRESH), at(EXPIRED), true],
		["an active label shows nothing a second later", ACTIVE, at(LAST_FRESH), at(LAST_FRESH + 1n), false],
		["a list too young shows nothing once it is fresh", AGE, at(ROOT_TIME - 1_000n), at(FRESH), false],
		["an active label shows nothing under other lists", ACTIVE, at(FRESH), at(FRESH + 72n, 8n), false],
	])("while it is checked again, %s", async (_, first, before, after, stands) => {
		const { calls, result, rerender } = mount(before)
		await waitFor(() => expect(calls).toHaveLength(1))
		act(() => calls[0]?.answer(first))
		await waitFor(() => expect(result.current.data).toEqual(first))
		rerender({ view: after })
		await waitFor(() => expect(calls).toHaveLength(2))
		expect(result.current.data).toEqual(stands ? first : undefined)
		act(() => calls[1]?.answer({ state: "ABSENT" }))
		await waitFor(() => expect(result.current.data).toEqual({ state: "ABSENT" }))
	})

	// A Cancel holds the list: the row reads the failure, and no earlier answer may stand in for it.
	test("an active label whose next refetch failed shows nothing at the next block", async () => {
		const { calls, result, rerender } = mount(at(FRESH))
		await waitFor(() => expect(calls).toHaveLength(1))
		act(() => calls[0]?.answer(ACTIVE))
		await waitFor(() => expect(result.current.data).toEqual(ACTIVE))
		void result.current.refetch()
		await waitFor(() => expect(calls).toHaveLength(2))
		act(() => calls[1]?.fail(new AllowListError("LIST_CANCELLED")))
		await waitFor(() => expect(result.current.error).toMatchObject({ code: "LIST_CANCELLED" }))
		rerender({ view: at(FRESH + 72n) })
		await waitFor(() => expect(calls).toHaveLength(3))
		expect(result.current.data).toBeUndefined()
	})

	test("an active label whose next block's check failed shows nothing on a Refresh or at the block after", async () => {
		const { calls, result, rerender } = mount(at(FRESH))
		await waitFor(() => expect(calls).toHaveLength(1))
		act(() => calls[0]?.answer(ACTIVE))
		await waitFor(() => expect(result.current.data).toEqual(ACTIVE))
		rerender({ view: at(FRESH + 72n) })
		await waitFor(() => expect(calls).toHaveLength(2))
		act(() => calls[1]?.fail(new AllowListError("LIST_CANCELLED")))
		await waitFor(() => expect(result.current.error).toMatchObject({ code: "LIST_CANCELLED" }))
		void result.current.refetch()
		await waitFor(() => expect(calls).toHaveLength(3))
		expect(result.current.data).toBeUndefined()
		act(() => calls[2]?.fail(new AllowListError("LIST_CANCELLED")))
		await waitFor(() => expect(result.current.error).toMatchObject({ code: "LIST_CANCELLED" }))
		rerender({ view: at(FRESH + 144n) })
		await waitFor(() => expect(calls).toHaveLength(4))
		expect(result.current.data).toBeUndefined()
	})
})

test("a registry never posted that is then reset at the same time is checked again, so its rows say which", async () => {
	const { source } = createFixtureSource(null)
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
	const none = { root: 0n, poolRoot: 0n, birthRoot: 0n, l1Block: 0n, rootTime: 0n, poolSize: 0n, birthSize: 0n }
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
		const requestStatus = vi.fn(async (): Promise<RequestStatus> => ({ status: "paid", amount: 1n }))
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

	test("a poll stopped at its page limit is not polled, read on focus or refreshed by a send; a new mount reads again, even in the same millisecond", async () => {
		vi.spyOn(Date, "now").mockReturnValue(1_000_000)
		const requestStatus = vi.fn(async (): Promise<RequestStatus> => {
			throw new StatusLimitReached()
		})
		const { client, render } = mount(requestStatus)
		const first = render()
		await waitFor(() => expect(first.result.current.isError).toBe(true))
		act(() => focusManager.setFocused(false))
		act(() => focusManager.setFocused(true))
		await act(() => client.invalidateQueries())
		await pause(100)
		expect(requestStatus).toHaveBeenCalledOnce()
		expect(first.result.current.isError).toBe(true)
		first.unmount()
		render()
		await waitFor(() => expect(requestStatus).toHaveBeenCalledTimes(2))
	})
})
