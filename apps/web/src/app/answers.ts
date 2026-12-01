/**
 * Whether a read answered after a moment, by TanStack's answer counts rather than timestamps: an answer
 * written in the same millisecond as the moment, by a read started before it, never counts.
 */
import { hashKey, type Query, type QueryCache, type QueryClient, type QueryKey, useQueryClient } from "@tanstack/react-query"
import { useCallback, useSyncExternalStore } from "react"

/** How many times a query has answered, with data and with an error. */
interface Answers {
	data: number
	error: number
}

/** Each cached query's answers at one moment. Keyed by the query itself, so one made later counts from zero. */
export type AnswersAt = ReadonlyMap<Query, Answers>

export interface Answered {
	data: boolean
	error: boolean
}

const answersOf = (q: Query | undefined): Answers => ({ data: q?.state.dataUpdateCount ?? 0, error: q?.state.errorUpdateCount ?? 0 })

/**
 * Reads every query under `prefixes` again and returns what each had answered before. One synchronous
 * pass: a read out at the call is cancelled before it can answer, even a first read with no data, which
 * a refetch would otherwise join, so every later answer comes from a read started after the call.
 * Active queries read again; inactive ones are only marked stale.
 */
export function rereadFrom(client: QueryClient, prefixes: readonly QueryKey[]): AnswersAt {
	const cache = client.getQueryCache()
	const at = new Map(prefixes.flatMap((queryKey) => cache.findAll({ queryKey })).map((q) => [q, answersOf(q)] as const))
	for (const queryKey of prefixes) void client.cancelQueries({ queryKey })
	for (const queryKey of prefixes) void client.invalidateQueries({ queryKey })
	return at
}

/** Whether the query under `key` answered with data, or with an error, since `at`. */
export function answeredSince(cache: QueryCache, at: AnswersAt, key: QueryKey): Answered {
	const q = cache.get(hashKey(key))
	const now = answersOf(q)
	const was = (q && at.get(q)) ?? { data: 0, error: 0 }
	return { data: now.data > was.data, error: now.error > was.error }
}

/** `answeredSince` for each of `keys`, rendering again when one of them answers; empty without `at`. */
export function useAnsweredSince(at: AnswersAt | null, keys: readonly QueryKey[]): Answered[] {
	const cache = useQueryClient().getQueryCache()
	const subscribe = useCallback((notify: () => void) => cache.subscribe(notify), [cache])
	const read = () => (at === null ? [] : keys.map((key) => answeredSince(cache, at, key)))
	// A string, so React renders again only when one of these answers moves, not on every cache event.
	useSyncExternalStore(subscribe, () =>
		read()
			.map((a) => `${+a.data}${+a.error}`)
			.join(),
	)
	return read()
}
