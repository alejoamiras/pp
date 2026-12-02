import { createServer, type RequestListener, type Server, type ServerResponse } from "node:http"
import type { AddressInfo, Socket } from "node:net"
import { createPublicClient, type Hex, http, type Transport, toHex } from "viem"
import { afterAll, expect, it } from "vitest"
import { discoverer, servedHeads } from "../../src/discovery.ts"
import { l1Transport } from "../../src/l1-transport.ts"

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

const FAST = { timeout: 300, retryCount: 0 }
const reader = (transport: Transport) => createPublicClient({ transport, ccipRead: false })

it("ends a read whose body stalls after its headers at the request timeout, and the pass queued behind it then runs", async () => {
	let requests = 0
	const url = await serve(({ id }, res) => {
		res.writeHead(200, { "content-type": "application/json" })
		if (requests++ === 0) res.write('{"jsonrpc":"2.0","id":')
		else res.end(JSON.stringify({ jsonrpc: "2.0", id, result: "0x10" }))
	})
	const heads = servedHeads()
	const reads = reader(l1Transport(url, heads, FAST))
	let cursor: Hex = "0x0"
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
					cursor = toHex(await reads.getBlockNumber())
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

it("answers as viem's own fetch does for an error status with a body, a body that is not JSON, and no body", async () => {
	const url = await serve(({ id, path }, res) => {
		if (path === "/ok")
			return void res
				.writeHead(200, { "content-type": "application/json" })
				.end(JSON.stringify({ jsonrpc: "2.0", id, result: "0x10" }))
		if (path === "/down") return void res.writeHead(503, { "content-type": "text/plain" }).end("upstream down")
		if (path === "/rpc-error")
			return void res
				.writeHead(500, { "content-type": "application/json" })
				.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "header not found" } }))
		if (path === "/text") return void res.writeHead(200, { "content-type": "text/plain" }).end("not json")
		// Past viem's 10 MiB cap and then stalled, with no length announced: only a read that stops at the cap ends before the timeout.
		if (path === "/large")
			return void res.writeHead(200, { "content-type": "application/json" }).write("x".repeat(10 * 1024 * 1024 + 1))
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
				}),
			)
	const outcomes = []
	for (const path of ["/ok", "/down", "/rpc-error", "/text", "/empty", "/large"]) {
		const viems = await outcome(http(`${url}${path}`, FAST))
		expect(await outcome(l1Transport(`${url}${path}`, servedHeads(), FAST)), path).toEqual(viems)
		outcomes.push(viems)
	}
	expect(outcomes.map((o) => ("result" in o ? "result" : o.name))).toEqual([
		"result",
		"HttpRequestError",
		"InvalidInputRpcError",
		"HttpRequestError",
		"result",
		"ResponseBodyTooLargeError",
	])
})
