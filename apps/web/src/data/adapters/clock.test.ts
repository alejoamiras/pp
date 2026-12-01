import { describe, expect, test } from "vitest"
import { stackClock } from "./clock"

const NODE = "http://127.0.0.1:8080"
const l1 = { getBlock: async () => ({ timestamp: 1_700_000_100n }) } as unknown as Parameters<typeof stackClock>[0]
const answering = (body: unknown): typeof fetch => (async () => new Response(JSON.stringify(body))) as typeof fetch
const block = (timestamp: unknown) => ({ jsonrpc: "2.0", id: 1, result: { header: { globalVariables: { timestamp } } } })

describe("the stack's chain clock", () => {
	test("reads each chain's latest block time; a node answer without one is an error, never a zero", async () => {
		await expect(stackClock(l1, NODE, answering(block("1700000000"))).aztecNow()).resolves.toBe(1_700_000_000n)
		await expect(stackClock(l1, NODE, answering(block("0x6553f100"))).aztecNow()).resolves.toBe(1_700_000_000n)
		await expect(stackClock(l1, NODE, answering(block(1.5))).aztecNow()).rejects.toThrow(/node_getBlockData: unexpected answer/)
		await expect(stackClock(l1, NODE, answering({ jsonrpc: "2.0", id: 1, result: null })).aztecNow()).rejects.toThrow(
			/node_getBlockData: unexpected answer/,
		)
		await expect(stackClock(l1, NODE, answering(block("1"))).l1Now()).resolves.toBe(1_700_000_100n)
	})

	test("asks the node for its finalized block; an answer that is no block number is an error", async () => {
		const asked: unknown[] = []
		const node = (result: unknown): typeof fetch =>
			(async (_url: string, init: RequestInit) => {
				asked.push(JSON.parse(init.body as string))
				return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }))
			}) as typeof fetch
		await expect(stackClock(l1, NODE, node(41)).aztecFinalized()).resolves.toBe(41)
		expect(asked).toEqual([expect.objectContaining({ method: "node_getBlockNumber", params: ["finalized"] })])
		await expect(stackClock(l1, NODE, node(-1)).aztecFinalized()).rejects.toThrow(/unexpected answer/)
		await expect(stackClock(l1, NODE, node(null)).aztecFinalized()).rejects.toThrow(/unexpected answer/)
	})

	test("takes a number only as the whole string, unsigned and without leading zeros, and a finalized block only while exact", async () => {
		for (const timestamp of ["-5", "007"])
			await expect(stackClock(l1, NODE, answering(block(timestamp))).aztecNow(), timestamp).rejects.toThrow(/unexpected answer/)
		for (const result of ["-5", "007", "9999999999999999"]) {
			const finalized = stackClock(l1, NODE, answering({ jsonrpc: "2.0", id: 1, result })).aztecFinalized()
			await expect(finalized, result).rejects.toThrow(/unexpected answer/)
		}
	})

	test("an HTTP error is an error whatever its body says", async () => {
		const failing = (async () => new Response(JSON.stringify(block("1700000000")), { status: 503 })) as typeof fetch
		await expect(stackClock(l1, NODE, failing).aztecNow()).rejects.toThrow("node_getBlockData: HTTP 503")
	})
})
