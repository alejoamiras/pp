import type { ServerResponse } from "node:http"
import { createPublicClient, createWalletClient, type Hex } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { anvil } from "viem/chains"
import { afterAll, expect, it } from "vitest"
import { boundedHttp } from "../src/index.ts"
import { answerBlock, rpcServers } from "./support/rpc-server.ts"

const servers = rpcServers()
afterAll(() => servers.close())

/** How an endpoint answers a request it refuses. */
type Refusal = (res: ServerResponse, id: number) => void

const http429 =
	(retryAfter?: string): Refusal =>
	(res) =>
		res.writeHead(429, { "content-type": "text/plain", ...(retryAfter && { "retry-after": retryAfter }) }).end("slow down")

/** An endpoint that answers `refusal` while `refusing(seen)` holds, `seen` counting its earlier requests; records each. */
async function limited(refusing: (seen: number) => boolean, refusal: Refusal = http429()) {
	const at: { method: string; ms: number }[] = []
	const t0 = performance.now()
	const url = await servers.serve(({ id, method }, res) => {
		const seen = at.length
		at.push({ method, ms: performance.now() - t0 })
		if (refusing(seen)) return refusal(res, id)
		if (method === "eth_sendRawTransaction") return res.end(JSON.stringify({ jsonrpc: "2.0", id, result: `0x${"ab".repeat(32)}` }))
		answerBlock(res, id)
	})
	const gap = (i: number) => (at[i] as { ms: number }).ms - (at[i - 1] as { ms: number }).ms
	return { at, url, gap }
}

const reads = (url: string, o: { retryCount?: number; rateLimitBudgetMs?: number } = {}) =>
	createPublicClient({ transport: boundedHttp(url, { timeout: 5_000, ...o }), ccipRead: false })

it("asks a refused read again, one request a wait, once viem's own retries are spent, and answers when the endpoint does", async () => {
	const { at, url, gap } = await limited((seen) => seen < 4)
	expect(await reads(url, { retryCount: 1 }).getBlockNumber({ cacheTime: 0 })).toBe(16n)
	expect(at.length).toBe(5)
	// Each refusal doubles the endpoint's pace, viem's own retry included: at least half of 500 ms, then of 1 s, 2 s, 4 s.
	expect([gap(1), gap(2), gap(3), gap(4)].every((g, i) => g >= 250 * 2 ** i - 5)).toBe(true)
}, 15_000)

it("throws viem's own refusal, the body's first 1,000 characters in it, once the next wait would end past the budget", async () => {
	const { at, url } = await limited(
		() => true,
		(res) => res.writeHead(429, { "content-type": "text/plain" }).end('"'.repeat(5_000)),
	)
	const err = await reads(url, { retryCount: 0, rateLimitBudgetMs: 1_500 })
		.getBlockNumber({ cacheTime: 0 })
		.catch((e: unknown) => e)
	expect(err).toMatchObject({ name: "HttpRequestError", status: 429 })
	expect(JSON.parse((err as { details: string }).details)).toBe('"'.repeat(1_000))
	// A first wait of at most 500 ms fits in 1.5 s; after a second of at least 500 ms, a third of at least 1 s does not.
	expect(at.length).toBeGreaterThanOrEqual(2)
	expect(at.length).toBeLessThanOrEqual(3)
})

it("waits at least a refusal's Retry-After in seconds", async () => {
	const { url, gap } = await limited((seen) => seen < 2, http429("1"))
	expect(await reads(url, { retryCount: 0 }).getBlockNumber({ cacheTime: 0 })).toBe(16n)
	expect([gap(1), gap(2)].every((g) => g >= 995)).toBe(true)
})

it("waits at least the time left until a Retry-After's HTTP date", async () => {
	// HTTP dates have whole seconds: two seconds ahead leaves at least one.
	const { url, gap } = await limited(
		(seen) => seen < 1,
		(res, id) => http429(new Date(Date.now() + 2_000).toUTCString())(res, id),
	)
	expect(await reads(url, { retryCount: 0 }).getBlockNumber({ cacheTime: 0 })).toBe(16n)
	expect(gap(1)).toBeGreaterThanOrEqual(995)
})

it("ends within its budget a read whose refusals name a Retry-After date already past, never asking without a pause", async () => {
	const { at, url, gap } = await limited(() => true, http429("Wed, 21 Oct 2015 07:28:00 GMT"))
	await expect(reads(url, { retryCount: 0, rateLimitBudgetMs: 1_200 }).getBlockNumber({ cacheTime: 0 })).rejects.toMatchObject({
		status: 429,
	})
	expect(at.length).toBeGreaterThanOrEqual(2)
	expect(at.length).toBeLessThanOrEqual(3)
	expect(gap(1)).toBeGreaterThanOrEqual(245)
})

it("asks a read again on a JSON-RPC 429 inside a 200, an HTTP 429 with a JSON-RPC body, keeping its Retry-After, and an empty one", async () => {
	const inside = await limited(
		(seen) => seen < 2,
		(res, id) => res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: 429, message: "too many requests" } })),
	)
	expect(await reads(inside.url, { retryCount: 0 }).getBlockNumber({ cacheTime: 0 })).toBe(16n)
	expect(inside.at.length).toBe(3)

	const body = await limited(
		(seen) => seen < 1,
		(res, id) =>
			res
				.writeHead(429, { "content-type": "application/json", "retry-after": "1" })
				.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32005, message: "request limit reached" } })),
	)
	expect(await reads(body.url, { retryCount: 0 }).getBlockNumber({ cacheTime: 0 })).toBe(16n)
	expect(body.at.length).toBe(2)
	expect(body.gap(1)).toBeGreaterThanOrEqual(995)

	const empty = await limited(
		(seen) => seen < 1,
		(res) => res.writeHead(429, { "content-type": "application/json" }).end(),
	)
	expect(await reads(empty.url, { retryCount: 0 }).getBlockNumber({ cacheTime: 0 })).toBe(16n)
	expect(empty.at.length).toBe(2)
})

it("ends a read aborted while it waits to ask again with the signal's reason, before the wait would end", async () => {
	const stop = new AbortController()
	let refusedAt = 0
	const { at, url } = await limited(
		() => true,
		(res, id) => {
			http429("5")(res, id)
			refusedAt = performance.now()
			// The refusal is on its way: the abort lands while the read waits its 5 s.
			setTimeout(() => stop.abort(new Error("left the page")), 200)
		},
	)
	const read = reads(url, { retryCount: 0 }).request({ method: "eth_blockNumber" }, { signal: stop.signal })
	await expect(read).rejects.toThrow("left the page")
	expect(performance.now() - refusedAt).toBeLessThan(4_000)
	expect(at.length).toBe(1)
}, 10_000)

it("never asks again on another error, nor ever a refused send: only viem's own attempts reach the endpoint", async () => {
	const down = await limited(
		() => true,
		(res) => res.writeHead(503, { "content-type": "text/plain" }).end("upstream down"),
	)
	await expect(reads(down.url, { retryCount: 0 }).getBlockNumber({ cacheTime: 0 })).rejects.toMatchObject({ status: 503 })
	expect(down.at.length).toBe(1)

	const account = privateKeyToAccount(`0x${"11".repeat(32)}` as Hex)
	const sender = (url: string) =>
		createWalletClient({ account, chain: anvil, transport: boundedHttp(url, { timeout: 5_000, retryCount: 1 }) })
	const plain = await limited(() => true)
	await expect(sender(plain.url).request({ method: "eth_sendRawTransaction", params: ["0x00"] })).rejects.toMatchObject({ status: 429 })
	expect(plain.at.map((r) => r.method)).toEqual(["eth_sendRawTransaction", "eth_sendRawTransaction"])

	// A send's 429 with a JSON-RPC body reaches viem as that error, which it does not retry, as it did before.
	const rpc = await limited(
		() => true,
		(res, id) =>
			res
				.writeHead(429, { "content-type": "application/json" })
				.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32602, message: "invalid params" } })),
	)
	await expect(sender(rpc.url).request({ method: "eth_sendRawTransaction", params: ["0x00"] })).rejects.toMatchObject({
		name: "InvalidParamsRpcError",
	})
	expect(rpc.at.length).toBe(1)
})

it("is off at a budget of 0: a refused read ends with viem's own attempts", async () => {
	const { at, url } = await limited(() => true)
	await expect(reads(url, { retryCount: 1, rateLimitBudgetMs: 0 }).getBlockNumber({ cacheTime: 0 })).rejects.toMatchObject({
		status: 429,
	})
	expect(at.length).toBe(2)
})
