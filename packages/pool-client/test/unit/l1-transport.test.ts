import { createServer, type RequestListener, type Server, type ServerResponse } from "node:http"
import type { AddressInfo, Socket } from "node:net"
import { createPublicClient, type Hex, http, type Transport, toHex } from "viem"
import { afterAll, expect, it } from "vitest"
import { discoverer, servedHeads } from "../../src/discovery.ts"
import { L1_REQUEST_TIMEOUT_MS, l1Transport } from "../../src/l1-transport.ts"

const servers: Server[] = []
const sockets = new Set<Socket>()
afterAll(async () => {
	for (const s of sockets) s.destroy()
	await Promise.all(servers.map((s) => new Promise((r) => s.close(r))))
})

/** A JSON-RPC server on port 0 that answers each request as `answer` says, with the request's id and path. */
async function serve(answer: (req: { id: number; path: string }, res: ServerResponse) => void): Promise<string> {
	const handler: RequestListener = (req, res) => {
		let raw = ""
		req.on("data", (c) => {
			raw += c
		})
		req.on("end", () => answer({ id: (JSON.parse(raw) as { id: number }).id, path: req.url ?? "/" }, res))
	}
	const server = createServer(handler)
	server.on("connection", (s) => {
		sockets.add(s)
		s.on("close", () => sockets.delete(s))
	})
	servers.push(server)
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

const answer = (res: ServerResponse, id: number) =>
	res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result: "0x10" }))
const reader = (transport: Transport) => createPublicClient({ transport, ccipRead: false })

it("times each attempt out at 30 s, the body included, and keeps viem's three retries", () => {
	expect(L1_REQUEST_TIMEOUT_MS).toBe(30_000)
	expect(l1Transport("http://127.0.0.1:9", servedHeads())({}).config).toMatchObject({ timeout: L1_REQUEST_TIMEOUT_MS, retryCount: 3 })
})

it("ends a read whose body stalls after its headers at the request timeout, and the pass queued behind it then runs", async () => {
	let requests = 0
	const url = await serve(({ id }, res) => {
		if (requests++ > 0) return answer(res, id)
		res.writeHead(200, { "content-type": "application/json" }).write('{"jsonrpc":"2.0","id":')
	})
	const heads = servedHeads()
	// Only the read the test waits out runs on a short timeout; the healthy one keeps the transport's own.
	const reads = [reader(l1Transport(url, heads, { timeout: 300, retryCount: 0 })), reader(l1Transport(url, heads))]
	let cursor: Hex = "0x0"
	let pass = 0
	const sync = discoverer(
		{
			noteManager: {
				getSyncCursor: () => cursor,
				setSyncCursor: (b) => {
					cursor = b
				},
			},
			session: {
				discoverNotes: async () => {
					cursor = toHex(await (reads[pass++] as (typeof reads)[0]).getBlockNumber())
				},
			},
		},
		heads,
	)
	const stalled = sync()
	const queued = sync()
	await expect(stalled).rejects.toMatchObject({ name: "TimeoutError" })
	await queued
	expect([requests, cursor]).toEqual([2, "0x10"])
})

it("waits at most its bound on a retry's Retry-After, however long the answer names", async () => {
	let requests = 0
	const url = await serve(({ id }, res) => {
		if (requests++ > 0) return answer(res, id)
		res.writeHead(429, { "content-type": "text/plain", "retry-after": "3600" }).end("slow down")
	})
	const reads = reader(l1Transport(url, servedHeads(), { retryCount: 1, maxRetryAfterS: 1 }))
	expect(await reads.getBlockNumber()).toBe(16n)
	expect(requests).toBe(2)
})

it("answers as viem's own fetch does for an error status with a body, a body that is not JSON, no body, and one past the cap", async () => {
	const MiB = 1024 * 1024
	const url = await serve(({ id, path }, res) => {
		if (path === "/ok") return answer(res, id)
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
		expect(await outcome(l1Transport(`${url}${path}`, servedHeads(), { retryCount: 0 })), path).toEqual(viems)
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
