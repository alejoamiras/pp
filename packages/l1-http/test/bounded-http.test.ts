import { createPublicClient, http, type Transport } from "viem"
import { afterAll, expect, it } from "vitest"
import { BOUNDED_HTTP_KEY, boundedHttp } from "../src/index.ts"
import { answerBlock, rpcServers, stallBody } from "./support/rpc-server.ts"

const servers = rpcServers()
afterAll(() => servers.close())

const reader = (transport: Transport) => createPublicClient({ transport, ccipRead: false })

it("carries its key and the caller's timeout, and keeps viem's three retries unless told otherwise", () => {
	expect(boundedHttp("http://127.0.0.1:9", { timeout: 1234 })({}).config).toMatchObject({
		key: BOUNDED_HTTP_KEY,
		timeout: 1234,
		retryCount: 3,
	})
	expect(boundedHttp("http://127.0.0.1:9", { timeout: 1, retryCount: 0 })({}).config.retryCount).toBe(0)
})

it("ends a read whose body stalls after its headers at the timeout, and the next read on the same endpoint answers", async () => {
	let requests = 0
	const url = await servers.serve(({ id }, res) => (requests++ > 0 ? answerBlock(res, id) : stallBody(res)))
	const transport = boundedHttp(url, { timeout: 300, retryCount: 0 })
	await expect(reader(transport).getBlockNumber({ cacheTime: 0 })).rejects.toMatchObject({ name: "TimeoutError" })
	expect(await reader(transport).getBlockNumber({ cacheTime: 0 })).toBe(16n)
	expect(requests).toBe(2)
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

it("answers as viem's own fetch does for an error status with a body, a body that is not JSON, no body, and one past the cap", async () => {
	const MiB = 1024 * 1024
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
		res.writeHead(204).end()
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
	for (const path of ["/ok", "/down", "/rpc-error", "/text", "/empty", "/announced", "/large"]) {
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
		"ResponseBodyTooLargeError",
		"ResponseBodyTooLargeError",
	])
})
