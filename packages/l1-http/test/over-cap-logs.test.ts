import type { ServerResponse } from "node:http"
import { createPublicClient } from "viem"
import { afterAll, afterEach, expect, it, vi } from "vitest"
import { boundedFetch, boundedHttp } from "../src/index.ts"
import { rpcServers } from "./support/rpc-server.ts"

const MiB = 1024 * 1024
const servers = rpcServers()
afterAll(() => servers.close())
afterEach(() => void vi.unstubAllGlobals())

/** Answers past the 10 MiB cap: one announced by its length, then stalled, and one streamed without a length. */
const OVER_CAP = {
	announced: (res: ServerResponse, status: number) =>
		res.writeHead(status, { "content-type": "application/json", "content-length": String(11 * MiB) }).write("{"),
	streamed: (res: ServerResponse, status: number) =>
		res.writeHead(status, { "content-type": "application/json" }).write("x".repeat(10 * MiB + 1)),
}

/** A node that answers every request over the cap with `status`, counting the requests. */
async function overCapNode(kind: keyof typeof OVER_CAP, status = 200) {
	let requests = 0
	const url = await servers.serve((_, res) => {
		requests++
		OVER_CAP[kind](res, status)
	})
	return { url, requests: () => requests }
}

const call = (id: unknown, method: string) =>
	JSON.stringify({ jsonrpc: "2.0", id, method, params: [{ fromBlock: "0x1", toBlock: "0x3e8" }] })
const post = (url: string, body: string) => boundedFetch()(url, { method: "POST", headers: { "content-type": "application/json" }, body })

it.each(["announced", "streamed"] as const)(
	"an eth_getLogs answer over the cap (%s) reaches viem as -32602, which it does not retry: one request",
	async (kind) => {
		const node = await overCapNode(kind)
		const client = createPublicClient({ transport: boundedHttp(node.url, { timeout: 10_000, retryCount: 3 }), ccipRead: false })
		const err = await client
			.request({ method: "eth_getLogs", params: [{ fromBlock: "0x1", toBlock: "0x3e8" }] })
			.catch((e: unknown) => e)
		expect(err).toMatchObject({ name: "InvalidParamsRpcError", code: -32602, details: expect.stringContaining("10 MiB") })
		expect(node.requests()).toBe(1)
	},
)

it.each([7, "a7"])("answers an over-cap eth_getLogs with the request's own id, %j, its type kept", async (id) => {
	const res = await post((await overCapNode("announced")).url, call(id, "eth_getLogs"))
	expect(res.status).toBe(200)
	expect(await res.json()).toEqual({ jsonrpc: "2.0", id, error: { code: -32602, message: expect.stringContaining("10 MiB") } })
})

it.each([
	["another method", call(7, "eth_call")],
	["a batch holding an eth_getLogs", `[${call(7, "eth_getLogs")}]`],
	["an eth_getLogs without a usable id", call(null, "eth_getLogs")],
	["an eth_getLogs without jsonrpc 2.0", JSON.stringify({ id: 7, method: "eth_getLogs", params: [] })],
	["an eth_getLogs under jsonrpc 1.0", JSON.stringify({ jsonrpc: "1.0", id: 7, method: "eth_getLogs", params: [] })],
	["a body that is not JSON", "eth_getLogs"],
])("refuses an over-cap answer to %s as before", async (_, body) => {
	await expect(post((await overCapNode("announced")).url, body)).rejects.toMatchObject({ name: "ResponseBodyTooLargeError" })
})

it.each([429, 502])("refuses an over-cap eth_getLogs answer with status %i as before, so viem backs off it", async (status) => {
	const node = await overCapNode("announced", status)
	await expect(post(node.url, call(7, "eth_getLogs"))).rejects.toMatchObject({ name: "ResponseBodyTooLargeError" })
})

/** `fetch` stubbed to answer over the cap and abort the request once its headers arrive, or as its body is cancelled. */
function abortedOverCap(when: "headers" | "cancel", announced: boolean) {
	const abort = new AbortController()
	const reason = new Error("the read timed out")
	vi.stubGlobal("fetch", async () => {
		if (when === "headers") abort.abort(reason)
		const body = new ReadableStream<Uint8Array>({
			pull: (c) => c.enqueue(new Uint8Array(10 * MiB + 1)),
			cancel: () => void (when === "cancel" && abort.abort(reason)),
		})
		const length: Record<string, string> = announced ? { "content-length": String(11 * MiB) } : {}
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

it("leaves viem retrying an over-cap answer to any other call", async () => {
	const node = await overCapNode("announced")
	const client = createPublicClient({ transport: boundedHttp(node.url, { timeout: 10_000, retryCount: 1 }), ccipRead: false })
	await expect(
		client.request({ method: "eth_call", params: [{ to: "0x0000000000000000000000000000000000000001" }, "latest"] }),
	).rejects.toMatchObject({
		name: "ResponseBodyTooLargeError",
	})
	expect(node.requests()).toBe(2)
})
