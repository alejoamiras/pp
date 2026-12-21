import type { ServerResponse } from "node:http"
import { createPublicClient } from "viem"
import { afterAll, afterEach, expect, it, vi } from "vitest"
import { boundedFetch, boundedHttp } from "../src/index.ts"
import { rpcServers } from "./support/rpc-server.ts"

const MiB = 1024 * 1024
/** The cap on every answer but a successful one to a single `eth_getLogs` request. */
const CAP = 10 * MiB
/** The cap on a successful answer to a single `eth_getLogs` request: a full block's logs. */
const LOGS_CAP = 128 * MiB
const servers = rpcServers()
afterAll(() => servers.close())
afterEach(() => void vi.unstubAllGlobals())

/** Writes `bytes` of `x` in shared 1 MiB writes, then nothing more: a body without a length that stalls past them. */
function streamPast(res: ServerResponse, bytes: number) {
	const mib = Buffer.alloc(MiB, "x")
	for (let sent = 0; sent < bytes; sent += MiB) res.write(sent + MiB <= bytes ? mib : mib.subarray(0, bytes - sent))
}

/** Answers past `cap`: one announced by its length, then stalled, and one streamed without a length. */
const OVER = {
	announced: (res: ServerResponse, status: number, cap: number) =>
		res.writeHead(status, { "content-type": "application/json", "content-length": String(cap + 1) }).write("{"),
	streamed: (res: ServerResponse, status: number, cap: number) => {
		res.writeHead(status, { "content-type": "application/json" })
		streamPast(res, cap + 1)
	},
}

/** A node that answers every request past `cap` with `status`, counting the requests. */
async function overCapNode(kind: keyof typeof OVER, cap: number, status = 200) {
	let requests = 0
	const url = await servers.serve((_, res) => {
		requests++
		OVER[kind](res, status, cap)
	})
	return { url, requests: () => requests }
}

const call = (id: unknown, method: string) =>
	JSON.stringify({ jsonrpc: "2.0", id, method, params: [{ fromBlock: "0x1", toBlock: "0x3e8" }] })
const post = (url: string, body: string) => boundedFetch()(url, { method: "POST", headers: { "content-type": "application/json" }, body })
const reader = (url: string, retryCount: number) =>
	createPublicClient({ transport: boundedHttp(url, { timeout: 10_000, retryCount }), ccipRead: false })

/** A vault `Note` log with empty `bytes`, the smallest log a scan matches, in geth's compact JSON: 600 bytes. */
const NOTE_LOG = {
	address: `0x${"11".repeat(20)}`,
	topics: [`0x${"22".repeat(32)}`, `0x${"33".repeat(32)}`],
	data: `0x${"00".repeat(64)}`,
	blockNumber: "0x9a6f3c",
	transactionHash: `0x${"44".repeat(32)}`,
	transactionIndex: "0x1f",
	blockHash: `0x${"55".repeat(32)}`,
	logIndex: "0x15b3",
	removed: false,
}

it("a full block's logs always fit: one block's eth_getLogs answer past 10 MiB reaches the caller whole, read once", async () => {
	const count = Math.ceil((CAP + 64 * 1024) / JSON.stringify(NOTE_LOG).length)
	let requests = 0
	const url = await servers.serve(({ id }, res) => {
		requests++
		const body = JSON.stringify({ jsonrpc: "2.0", id, result: Array.from({ length: count }, () => NOTE_LOG) })
		expect(body.length).toBeGreaterThan(CAP)
		res.writeHead(200, { "content-type": "application/json" }).end(body)
	})
	const logs = await reader(url, 3).request({ method: "eth_getLogs", params: [{ fromBlock: "0x9a6f3c", toBlock: "0x9a6f3c" }] })
	expect(logs).toHaveLength(count)
	expect(logs[0]).toEqual(NOTE_LOG)
	expect(requests).toBe(1)
})

it.each(["announced", "streamed"] as const)(
	"an eth_getLogs answer past the 128 MiB cap (%s) reaches viem as -32602, which it does not retry: one request",
	async (kind) => {
		const node = await overCapNode(kind, LOGS_CAP)
		const err = await reader(node.url, 3)
			.request({ method: "eth_getLogs", params: [{ fromBlock: "0x1", toBlock: "0x3e8" }] })
			.catch((e: unknown) => e)
		expect(err).toMatchObject({
			name: "InvalidParamsRpcError",
			code: -32602,
			details: "eth_getLogs answer over the client's 128 MiB cap",
		})
		expect(node.requests()).toBe(1)
	},
	30_000,
)

it.each([7, "a7"])("answers an over-cap eth_getLogs with the request's own id, %j, its type kept", async (id) => {
	const res = await post((await overCapNode("announced", LOGS_CAP)).url, call(id, "eth_getLogs"))
	expect(res.status).toBe(200)
	expect(await res.json()).toEqual({
		jsonrpc: "2.0",
		id,
		error: { code: -32602, message: "eth_getLogs answer over the client's 128 MiB cap" },
	})
})

it.each([
	["another method", call(7, "eth_call")],
	["a batch holding an eth_getLogs", `[${call(7, "eth_getLogs")}]`],
	["an eth_getLogs without a usable id", call(null, "eth_getLogs")],
	["an eth_getLogs without jsonrpc 2.0", JSON.stringify({ id: 7, method: "eth_getLogs", params: [] })],
	["an eth_getLogs under jsonrpc 1.0", JSON.stringify({ jsonrpc: "1.0", id: 7, method: "eth_getLogs", params: [] })],
	["a body that is not JSON", "eth_getLogs"],
])("refuses an answer past 10 MiB to %s as before", async (_, body) => {
	await expect(post((await overCapNode("announced", CAP)).url, body)).rejects.toMatchObject({
		name: "ResponseBodyTooLargeError",
		maxSize: CAP,
	})
})

it.each([429, 502])("refuses an eth_getLogs answer past 10 MiB with status %i as before, so viem backs off it", async (status) => {
	const node = await overCapNode("announced", CAP, status)
	await expect(post(node.url, call(7, "eth_getLogs"))).rejects.toMatchObject({ name: "ResponseBodyTooLargeError", maxSize: CAP })
})

it("keeps every other answer at 10 MiB on the transport that admits a full block's logs, a streamed one included", async () => {
	const node = await overCapNode("streamed", CAP)
	await expect(reader(node.url, 0).request({ method: "eth_blockNumber" })).rejects.toMatchObject({
		name: "ResponseBodyTooLargeError",
		maxSize: CAP,
	})
})

/** `fetch` stubbed to answer past the logs cap and abort the request once its headers arrive, or as its body is cancelled. */
function abortedOverCap(when: "headers" | "cancel", announced: boolean) {
	const abort = new AbortController()
	const reason = new Error("the read timed out")
	const chunk = new Uint8Array(16 * MiB)
	vi.stubGlobal("fetch", async () => {
		if (when === "headers") abort.abort(reason)
		const body = new ReadableStream<Uint8Array>({
			pull: (c) => c.enqueue(chunk),
			cancel: () => void (when === "cancel" && abort.abort(reason)),
		})
		const length: Record<string, string> = announced ? { "content-length": String(LOGS_CAP + 1) } : {}
		return new Response(body, { headers: { "content-type": "application/json", ...length } })
	})
	return { signal: abort.signal, reason }
}

it.each([
	["once its headers arrived, over an announced length", "headers", true],
	["during the cancel of an announced length", "cancel", true],
	["during the cancel of a streamed body at the cap", "cancel", false],
] as const)("rejects an over-cap eth_getLogs aborted %s with the abort's reason", async (_, when, announced) => {
	const { signal, reason } = abortedOverCap(when, announced)
	const read = boundedFetch()("http://127.0.0.1:9", { method: "POST", body: call(7, "eth_getLogs"), signal })
	await expect(read).rejects.toBe(reason)
})

it("leaves viem retrying an answer past 10 MiB to any other call", async () => {
	const node = await overCapNode("announced", CAP)
	await expect(
		reader(node.url, 1).request({ method: "eth_call", params: [{ to: "0x0000000000000000000000000000000000000001" }, "latest"] }),
	).rejects.toMatchObject({ name: "ResponseBodyTooLargeError" })
	expect(node.requests()).toBe(2)
})
