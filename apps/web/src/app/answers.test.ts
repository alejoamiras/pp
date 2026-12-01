import { QueryClient, QueryObserver } from "@tanstack/react-query"
import { afterEach, expect, test, vi } from "vitest"
import { answeredSince, rereadFrom } from "./answers"

afterEach(() => {
	vi.restoreAllMocks()
})

const KEY = ["k"] as const
const flush = () => new Promise((r) => setTimeout(r, 0))

test("a first read out at the call never counts, though a refetch alone would join it; the read started by the call does", async () => {
	const client = new QueryClient()
	const replies: ((v: number) => void)[] = []
	const stop = new QueryObserver(client, { queryKey: KEY, queryFn: () => new Promise<number>((r) => replies.push(r)) }).subscribe(
		() => {},
	)
	expect(replies).toHaveLength(1)
	const at = rereadFrom(client, [KEY])
	expect(replies, "the call starts its own read").toHaveLength(2)
	replies[0]?.(1)
	await flush()
	expect(answeredSince(client.getQueryCache(), at, KEY)).toEqual({ data: false, error: false })
	replies[1]?.(2)
	await flush()
	expect(answeredSince(client.getQueryCache(), at, KEY)).toEqual({ data: true, error: false })
	stop()
})

test("an answer written in the call's millisecond counts only if it came after the call", () => {
	vi.spyOn(Date, "now").mockReturnValue(1_000)
	const client = new QueryClient()
	client.setQueryData(KEY, 1)
	const at = rereadFrom(client, [KEY])
	expect(answeredSince(client.getQueryCache(), at, KEY).data).toBe(false)
	client.setQueryData(KEY, 2)
	expect(answeredSince(client.getQueryCache(), at, KEY).data).toBe(true)
})
