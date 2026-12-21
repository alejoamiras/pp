import { createPublicClient, http, type Transport } from "viem"
import { afterAll, afterEach, expect, it, vi } from "vitest"
import { BOUNDED_HTTP_KEY, boundedHttp } from "../src/index.ts"
import { answerBlock, rpcServers, stallBody } from "./support/rpc-server.ts"

const servers = rpcServers()
afterAll(() => servers.close())
afterEach(() => void vi.unstubAllGlobals())

const reader = (transport: Transport) => createPublicClient({ transport, ccipRead: false })

it("carries its key, the caller's timeout and redirect rule, and keeps viem's three retries unless told otherwise", () => {
	expect(boundedHttp("http://127.0.0.1:9", { timeout: 1234 })({}).config).toMatchObject({
		key: BOUNDED_HTTP_KEY,
		timeout: 1234,
		retryCount: 3,
	})
	expect(boundedHttp("http://127.0.0.1:9", { timeout: 1, retryCount: 0 })({}).config.retryCount).toBe(0)
	expect(boundedHttp("http://127.0.0.1:9", { timeout: 1 })({}).value?.fetchOptions).toBeUndefined()
	expect(boundedHttp("http://127.0.0.1:9", { timeout: 1, redirect: "error" })({}).value?.fetchOptions).toEqual({ redirect: "error" })
})

it.each([307, 302])("with redirect error, refuses a %i before its target sees a request; without, follows it", async (status) => {
	let target = 0
	const to = await servers.serve(({ id }, res) => {
		target++
		answerBlock(res, id)
	})
	const from = await servers.serve((_req, res) => void res.writeHead(status, { location: `${to}/` }).end())
	const refusing = boundedHttp(from, { timeout: 1000, retryCount: 0, redirect: "error" })
	await expect(reader(refusing).getBlockNumber({ cacheTime: 0 })).rejects.toMatchObject({ name: "HttpRequestError" })
	expect(target).toBe(0)
	await reader(boundedHttp(from, { timeout: 1000, retryCount: 0 }))
		.getBlockNumber({ cacheTime: 0 })
		.catch(() => {})
	expect(target).toBe(1)
})

it("ends a read whose body stalls after its headers at the timeout, and the next read on the same endpoint answers", async () => {
	let requests = 0
	const url = await servers.serve(({ id }, res) => (requests++ > 0 ? answerBlock(res, id) : stallBody(res)))
	const transport = boundedHttp(url, { timeout: 300, retryCount: 0 })
	await expect(reader(transport).getBlockNumber({ cacheTime: 0 })).rejects.toMatchObject({ name: "TimeoutError" })
	expect(await reader(transport).getBlockNumber({ cacheTime: 0 })).toBe(16n)
	expect(requests).toBe(2)
})

it("ends at the timeout a body that the runtime leaves open once the request is aborted", async () => {
	const partial = new TextEncoder().encode('{"jsonrpc":"2.0","id":')
	vi.stubGlobal("fetch", async () => {
		const body = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(partial) })
		return new Response(body, { headers: { "content-type": "application/json" } })
	})
	const reads = reader(boundedHttp("http://127.0.0.1:9", { timeout: 300, retryCount: 0 }))
	await expect(reads.getBlockNumber({ cacheTime: 0 })).rejects.toMatchObject({ name: "TimeoutError" })
})

it("cancels the body of an answer whose request was aborted before its body was read", async () => {
	const abort = new AbortController()
	let cancelled: unknown = "never"
	vi.stubGlobal("fetch", async () => {
		abort.abort(new Error("the caller gave up"))
		const body = new ReadableStream<Uint8Array>({
			cancel: (reason) => {
				cancelled = reason
			},
		})
		return new Response(body, { headers: { "content-type": "application/json" } })
	})
	const reads = reader(boundedHttp("http://127.0.0.1:9", { timeout: 10_000, retryCount: 0 }))
	await expect(reads.request({ method: "eth_blockNumber" }, { signal: abort.signal })).rejects.toThrow()
	expect(cancelled).toBe(abort.signal.reason)
})

it("waits at most its bound on a retry's Retry-After, however long the answer names", async () => {
	let requests = 0
	const url = await servers.serve(({ id }, res) => {
		if (requests++ > 0) return answerBlock(res, id)
		res.writeHead(429, { "content-type": "text/plain", "retry-after": "3600" }).end("slow down")
	})
	const reads = reader(boundedHttp(url, { timeout: 10_000, retryCount: 1, maxRetryAfterS: 1 }))
	expect(await reads.getBlockNumber()).toBe(16n)
	expect(requests).toBe(2)
})

it("answers as viem's own fetch does for an error status with a body, a body that is not JSON, no body (204, 205, 304), and one past the cap", async () => {
	const MiB = 1024 * 1024
	// The last two announce a length past the cap, on which viem's own fetch refuses them.
	const NO_BODY: Record<string, [number, Record<string, string>?]> = {
		"/empty": [204],
		"/reset": [205],
		"/not-modified": [304],
		"/empty-announced": [204, { "content-length": String(11 * MiB) }],
		"/not-modified-announced": [304, { "content-length": String(11 * MiB) }],
	}
	const url = await servers.serve(({ id, path }, res) => {
		if (path === "/ok") return answerBlock(res, id)
		if (path === "/down") return void res.writeHead(503, { "content-type": "text/plain", "retry-after": "2" }).end("upstream down")
		if (path === "/rpc-error")
			return void res
				.writeHead(500, { "content-type": "application/json" })
				.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "header not found" } }))
		if (path === "/text") return void res.writeHead(200, { "content-type": "text/plain" }).end("not json")
		// Each of these two stalls past what it sends, so only a read refused as viem refuses it ends at once.
		if (path === "/announced")
			return void res.writeHead(200, { "content-type": "application/json", "content-length": String(11 * MiB) }).write("{")
		if (path === "/large") return void res.writeHead(200, { "content-type": "application/json" }).write("x".repeat(10 * MiB + 1))
		const [status, headers] = NO_BODY[path] ?? [204]
		res.writeHead(status, headers).end()
	})
	const outcome = (transport: Transport) =>
		reader(transport)
			.request({ method: "eth_blockNumber" })
			.then(
				(result) => ({ result }),
				(e: { name: string; message: string; status?: number; code?: number; headers?: Headers }) => ({
					name: e.name,
					message: e.message,
					status: e.status,
					code: e.code,
					contentType: e.headers?.get("content-type"),
					retryAfter: e.headers?.get("retry-after"),
				}),
			)
	const outcomes = []
	for (const path of [
		"/ok",
		"/down",
		"/rpc-error",
		"/text",
		"/empty",
		"/reset",
		"/not-modified",
		"/announced",
		"/large",
		"/empty-announced",
		"/not-modified-announced",
	]) {
		const viems = await outcome(http(`${url}${path}`, { retryCount: 0 }))
		expect(await outcome(boundedHttp(`${url}${path}`, { timeout: 10_000, retryCount: 0 })), path).toEqual(viems)
		outcomes.push(viems)
	}
	expect(outcomes.map((o) => ("result" in o ? "result" : o.name))).toEqual([
		"result",
		"HttpRequestError",
		"InvalidInputRpcError",
		"HttpRequestError",
		"result",
		"result",
		"HttpRequestError",
		"ResponseBodyTooLargeError",
		"ResponseBodyTooLargeError",
		"ResponseBodyTooLargeError",
		"ResponseBodyTooLargeError",
	])
})
