import type { AztecNode } from "@aztec-labs/aztec.js/node"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { manifest, memoryStore } from "../test/client-fakes"
import { clientIo } from "./bridge-client"

type Init = { signal?: AbortSignal; body?: string }

/** Replaces `fetch` for one test, under fake timers when `fake`. */
function stubFetch(answer: (init: Init) => Promise<Response>, fake = true) {
	if (fake) vi.useFakeTimers()
	const calls: Init[] = []
	vi.stubGlobal(
		"fetch",
		vi.fn(async (_url: string, init: Init) => {
			calls.push(init)
			return answer(init)
		}),
	)
	onTestFinished(() => {
		vi.useRealTimers()
		vi.unstubAllGlobals()
	})
	return calls
}

const hang = (init: Init) => new Promise<Response>((_, fail) => init.signal?.addEventListener("abort", () => fail(init.signal?.reason)))

/** The client sends JSON-RPC batches, so every request in the body gets `result`. */
const rpc = (init: Init, result: unknown) =>
	new Response(JSON.stringify((JSON.parse(init.body ?? "[]") as { id: number }[]).map(({ id }) => ({ jsonrpc: "2.0", id, result }))), {
		headers: { "content-type": "application/json" },
	})

describe("the bridge client's Aztec node", () => {
	it("aborts each attempt the node never answers at 30 s, so the read fails after aztec.js's three retries", async () => {
		const calls = stubFetch(hang)
		const { node } = clientIo(manifest(), memoryStore().store)
		const read = node.getChainTips().then(
			() => "answered",
			() => "failed",
		)
		await vi.advanceTimersByTimeAsync(4 * 30_000 + 6_000 - 1)
		expect(calls.map((c) => c.signal?.aborted)).toEqual([true, true, true, false])
		await vi.advanceTimersByTimeAsync(1)
		expect(await read).toBe("failed")
	})

	it("aborts an attempt whose body stalls after its headers, as one that never answers", async () => {
		const stall = (init: Init) =>
			Promise.resolve(
				new Response(
					new ReadableStream({ start: (c) => init.signal?.addEventListener("abort", () => c.error(init.signal?.reason)) }),
				),
			)
		const calls = stubFetch(stall)
		const { node } = clientIo(manifest(), memoryStore().store)
		const read = node.getChainTips().then(
			() => "answered",
			() => "failed",
		)
		await vi.advanceTimersByTimeAsync(4 * 30_000 + 6_000)
		expect(calls.map((c) => c.signal?.aborted)).toEqual([true, true, true, true])
		expect(await read).toBe("failed")
	})

	it("retries a 5xx on aztec.js's schedule, and leaves no deadline running once answered", async () => {
		const calls = stubFetch(async (init) => (calls.length === 1 ? new Response("{}", { status: 503 }) : rpc(init, 7)))
		const { node } = clientIo(manifest(), memoryStore().store)
		const read = (node as unknown as AztecNode).getBlockNumber()
		await vi.advanceTimersByTimeAsync(999)
		expect(calls).toHaveLength(1)
		await vi.advanceTimersByTimeAsync(1)
		expect(await read).toBe(7)
		expect(calls).toHaveLength(2)
		expect(vi.getTimerCount()).toBe(0)
	})

	it("answers as the node answers within the deadline, and sends a 4xx once", async () => {
		const calls = stubFetch(async (init) => {
			if (calls.length === 1) return rpc(init, 7)
			return new Response(JSON.stringify({ error: { message: "bad" } }), { status: 400 })
		}, false)
		const { node } = clientIo(manifest(), memoryStore().store)
		expect(await (node as unknown as AztecNode).getBlockNumber()).toBe(7)
		await expect((node as unknown as AztecNode).getBlockNumber()).rejects.toThrow()
		expect(calls).toHaveLength(2)
	})
})
