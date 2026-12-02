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
