// @vitest-environment jsdom
import { combineRoots } from "@pp/bridge-spec"
import type { RootRecord } from "@pp/label-paths"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { renderHook } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, expect, test, vi } from "vitest"
import { checkedSend } from "../data/adapters/token-sends"
import type { DataSource } from "../data/source"
import { browserTimer, POLL_MS } from "../data/timer"
import { hash, listOf, poolRoot, rig } from "../test-utils/list-server"
import { refreshAll, useListLoads } from "./queries"

afterEach(() => {
	vi.useRealTimers()
	vi.unstubAllGlobals()
})

type Session = ReturnType<typeof rig<typeof browserTimer>>

const LABELS = [11n, 33n, 44n, 55n]
const POLLS = 26
const hooks = { epoch: 0, handoff() {} }

/** Lets every answer already due reach the page; the fake clock stands still meanwhile. */
async function settle() {
	for (let i = 0; i < 8; i++) {
		await new Promise((r) => setImmediate(r))
		await vi.advanceTimersByTimeAsync(0)
	}
}

/**
 * Each request to the bot over a session, at the poll it came at: the page's own load hook under a query client as the
 * page makes it, on a fake clock, with the post that lands at a poll and `act` right after it. 7 is the first post; 8
 * adds 33 and 9 adds 44; 10 drops 22 and serves a list that does not match until poll 17. Label 55 is never listed.
 */
async function session(act: (r: Session, poll: number, signal: AbortSignal, client: QueryClient) => unknown, o: { hold?: boolean } = {}) {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"], now: 0 })
	const r = rig(o, browserTimer)
	const client = new QueryClient({ defaultOptions: { queries: { retry: 1, refetchInterval: POLL_MS, refetchOnWindowFocus: true } } })
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
	const hook = renderHook(() => useListLoads({ allowList: r.port } as unknown as DataSource, true), { wrapper })
	const stop = new AbortController()
	const posts: Record<number, () => RootRecord> = {
		0: () => listOf(r, 7n, [11n, 22n], 0n),
		4: () => listOf(r, 8n, [11n, 22n, 33n], combineRoots(poolRoot, 0n)),
		8: () => listOf(r, 9n, [11n, 22n, 33n, 44n], r.s.blocks.get(r.s.tip)?.record.root ?? 0n),
		12: () => listOf(r, 10n, [11n, 33n, 44n], 0n, 1n),
		17: () => listOf(r, 10n, [11n, 33n, 44n], 0n),
	}
	const acts: Promise<unknown>[] = []
	for (let poll = 0; poll < POLLS; poll++) {
		// The page's own poll starts each load as the clock reaches it; this loop only moves the clock.
		await vi.advanceTimersByTimeAsync(poll * POLL_MS - browserTimer.now())
		await settle()
		const posted = posts[poll]?.()
		if (posted && poll !== 17) r.post(40 + poll, 1_000 + poll * 6, posted)
		acts.push(Promise.resolve(act(r, poll, stop.signal, client)).catch(() => {}))
		await settle()
	}
	stop.abort()
	for (const w of r.w.made) w.release()
	await settle()
	await Promise.all(acts)
	hook.unmount()
	client.clear()
	vi.useRealTimers()
	return r.s.bot.map((url, i) => `${(r.s.botAt[i] ?? 0) / POLL_MS} ${url}`)
}

// Fails if when the list server is asked follows what the user does: a poll that waits on the worker, a retry timed
// from when the worker found a snapshot bad, or a send, Refresh, Cancel or crash that asks for a list.
test("the times of the page's requests to the list server are the same whatever the user does", async () => {
	const idle = await session(() => {})
	expect(idle).toEqual([
		"1 /v1/snapshots/7",
		"5 /v1/snapshots/8",
		"9 /v1/snapshots/9",
		// 10's snapshot is not its record's lists: it is asked for again a minute after its download, by then as posted.
		"13 /v1/snapshots/10",
		"23 /v1/snapshots/10",
	])
	const outcomes: string[] = []
	const sending = await session((r, poll, signal) => {
		const label = LABELS[poll % LABELS.length] as bigint
		return checkedSend(r.port, [label], { ...hooks, signal }, async () => ({ txHash: hash(poll) }) as never).then(
			() => outcomes.push(`${poll} ${label} sent`),
			(err: { code?: string }) => outcomes.push(`${poll} ${label} ${err.code}`),
		)
	})
	const refreshing = await session(async (r, _poll, _signal, client) => {
		await refreshAll(client)
		const view = await r.port.current()
		for (const label of LABELS) await r.port.check(view, label).catch(() => {})
	})
	/** A label check that holds the worker for `ms`. */
	const holding = (r: Session, ms: number) => {
		setTimeout(() => r.w.made[0]?.release(), ms)
		return r.port.current().then((view) => r.port.check(view, 11n))
	}
	// From poll 3 to 3 s past poll 10, across the posts of 8 and 9.
	const slow = await session((r, poll) => poll === 3 && holding(r, 7 * POLL_MS + 3_000), { hold: true })
	// For 30 s from poll 11, while 10's snapshot, which does not match, waits behind it.
	const slowBad = await session((r, poll) => poll === 11 && holding(r, 30_000), { hold: true })
	// A label check stopped with Cancel at poll 6, then Check again at poll 7.
	const stopped = await session(
		(r, poll) => {
			if (poll === 6) {
				const checking = r.port.current().then((view) => r.port.check(view, 11n))
				return settle().then(() => {
					r.port.cancel()
					return checking
				})
			}
			if (poll === 7) return r.port.current().then((view) => r.port.checkAgain(view))
		},
		{ hold: true },
	)
	// The worker dies between checks at poll 6.
	const crashed = await session((r, poll) => {
		if (poll === 6) r.w.made.at(-1)?.crash()
	})
	expect({ sending, refreshing, slow, slowBad, stopped, crashed }).toEqual({
		sending: idle,
		refreshing: idle,
		slow: idle,
		slowBad: idle,
		stopped: idle,
		crashed: idle,
	})
	// A send waits for the lists a record needs, goes on at once past a post that only added, fails with the load it
	// waited for while 10's snapshot does not match, and goes on once it does.
	expect(outcomes.filter((o) => /^(0|4|5|6|12|21|22) /.test(o))).toEqual([
		"0 11 sent",
		"4 11 sent",
		"5 33 sent",
		"6 44 LABEL_ABSENT",
		"12 11 LIST_MISMATCH",
		"21 33 LIST_MISMATCH",
		"22 44 sent",
	])
})
