import { BOUNDED_HTTP_KEY } from "@pp/l1-http"
import { answerBlock, rpcServers, stallBody } from "@pp/l1-http/testing"
import { createPublicClient, type Hex, type Transport, toHex } from "viem"
import { afterAll, expect, it } from "vitest"
import { discoverer, servedHeads } from "../../src/discovery.ts"
import { L1_REQUEST_TIMEOUT_MS, l1Transport } from "../../src/l1-transport.ts"

const servers = rpcServers()
afterAll(() => servers.close())

const reader = (transport: Transport) => createPublicClient({ transport, ccipRead: false })

it("is the bounded transport, timing each attempt out at 30 s, the body included, and keeping viem's three retries", () => {
	expect(L1_REQUEST_TIMEOUT_MS).toBe(30_000)
	expect(l1Transport("http://127.0.0.1:9", servedHeads())({}).config).toMatchObject({
		key: BOUNDED_HTTP_KEY,
		timeout: L1_REQUEST_TIMEOUT_MS,
		retryCount: 3,
	})
})

it("ends a read whose body stalls after its headers at the request timeout, and the pass queued behind it then runs", async () => {
	let requests = 0
	const url = await servers.serve(({ id, method }, res) => {
		// A served head starts the transport's finalized read, answered as by an endpoint that names none, and not counted.
		if (method === "eth_getBlockByNumber")
			return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result: null }))
		return requests++ > 0 ? answerBlock(res, id) : stallBody(res)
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
