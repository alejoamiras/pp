import type { ServerResponse } from "node:http"
import { createPublicClient, createWalletClient, type Hex } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { anvil } from "viem/chains"
import { afterAll, expect, it } from "vitest"
import { type BoundedHttpOptions, boundedFetch, boundedHttp } from "../src/index.ts"
import { answerBlock, rpcServers } from "./support/rpc-server.ts"

const servers = rpcServers()
afterAll(() => servers.close())

type Refusal = (res: ServerResponse, id: number) => void

const http429 =
	(retryAfter?: string): Refusal =>
	(res) =>
		res.writeHead(429, { "content-type": "text/plain", ...(retryAfter && { "retry-after": retryAfter }) }).end("slow down")
const insideA200: Refusal = (res, id) => res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: 429, message: "too many requests" } }))

/** An endpoint that refuses its first `refused` reads as `refusal` does and answers the rest; records when each arrives. */
async function endpoint(refused: number, refusal: Refusal = http429("1")) {
	const at: { method: string; ms: number }[] = []
	let reads = 0
	const url = await servers.serve(({ id, method }, res) => {
		at.push({ method, ms: performance.now() })
		if (method === "eth_sendRawTransaction") return res.end(JSON.stringify({ jsonrpc: "2.0", id, result: `0x${"ab".repeat(32)}` }))
		if (reads++ < refused) return refusal(res, id)
		answerBlock(res, id)
	})
	return { at, url, ms: (i: number) => (at[i] as { ms: number }).ms }
}

const reader = (url: string, o: Partial<BoundedHttpOptions> = {}) =>
	createPublicClient({ transport: boundedHttp(url, { timeout: 5_000, retryCount: 0, ...o }), ccipRead: false })
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms))

for (const [kind, refusal, holds] of [
	["an HTTP 429 naming 1 s", http429("1"), 990],
	["a JSON-RPC 429 inside a 200", insideA200, 245],
] as const) {
	it(`holds every client's reads to an endpoint after ${kind}, until its wait has passed`, async () => {
		const { at, url, ms } = await endpoint(1, refusal)
		const refused = reader(url).getBlockNumber({ cacheTime: 0 })
		// The second client asks once the first has its refusal: a read sent before it is not held.
		while (at.length === 0) await tick(5)
		await tick(50)
		expect(await reader(url).getBlockNumber({ cacheTime: 0 })).toBe(16n)
		expect(await refused).toBe(16n)
		expect(at.length).toBe(3)
		expect([ms(1), ms(2)].every((t) => t - ms(0) >= holds)).toBe(true)
	})
}

it("paces viem's own retry of a refused read, and counts reads refused together once", async () => {
	const own = await endpoint(1, http429())
	await reader(own.url, { retryCount: 1, rateLimitBudgetMs: 0 }).getBlockNumber({ cacheTime: 0 })
	// viem's own backoff is 150 ms; the pace's first wait is at least 250.
	expect(own.ms(1) - own.ms(0)).toBeGreaterThanOrEqual(245)

	const together = await endpoint(3, http429())
	const reads = [1, 2, 3].map(() => reader(together.url).getBlockNumber({ cacheTime: 0 }))
	expect(await Promise.all(reads)).toEqual([16n, 16n, 16n])
	// Three refusals of reads sent at once move the pace by one wait of at most 500 ms, not three doubling ones.
	expect(together.at.length).toBe(6)
	expect(together.ms(5) - together.ms(2)).toBeLessThan(900)
})

it("holds no read to another endpoint, nor any send, while an endpoint's refusal holds its reads", async () => {
	const limited = await endpoint(1, http429("2"))
	const other = await endpoint(0)
	await expect(reader(limited.url, { rateLimitBudgetMs: 0 }).getBlockNumber({ cacheTime: 0 })).rejects.toMatchObject({ status: 429 })
	const start = performance.now()
	expect(await reader(other.url).getBlockNumber({ cacheTime: 0 })).toBe(16n)
	const account = privateKeyToAccount(`0x${"11".repeat(32)}` as Hex)
	const sender = createWalletClient({ account, chain: anvil, transport: boundedHttp(limited.url, { timeout: 5_000, retryCount: 0 }) })
	await sender.request({ method: "eth_sendRawTransaction", params: ["0x00"] })
	expect(performance.now() - start).toBeLessThan(500)
	expect(limited.at.map((r) => r.method)).toEqual(["eth_blockNumber", "eth_sendRawTransaction"])
})

it("paces a viem that only takes its fetch, as the pool SDK's does", async () => {
	const { url, ms } = await endpoint(1)
	const fetchFn = boundedFetch()
	const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber" })
	expect((await fetchFn(url, { method: "POST", body })).status).toBe(429)
	expect((await fetchFn(url, { method: "POST", body })).status).toBe(200)
	expect(ms(1) - ms(0)).toBeGreaterThanOrEqual(990)
})
