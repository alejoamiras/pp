import { boundedHttp } from "@pp/l1-http"
import { rpcServers } from "@pp/l1-http/testing"
import { createPublicClient, custom } from "viem"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { foreignError } from "../test/client-fakes"
import { BlockNotServedError, isLagging, isNotServed, LAGGING_RETRIES, laggingTolerant, retryLagging } from "./lagging"

// publicnode's Sepolia answers, verbatim, for a read past the head of the backend it picked.
const NOT_FOUND = { code: -32001, message: "block not found: 0xba826f" }
const HASH_NOT_FOUND = { code: -32001, message: `block not found: hash 0x${"ab".repeat(32)}` }
const BEYOND_HEAD = { code: -32602, message: "block range extends beyond current head block: requested 12223087, head 12223037" }

/** A viem client whose node fails each call with the next of `answers` while any are left, then answers "0x". */
function clientFailing(...answers: object[]) {
	const request = vi.fn(async () => {
		const a = answers.shift()
		if (a) throw a
		return "0x"
	})
	const client = createPublicClient({ transport: laggingTolerant(custom({ request }, { retryCount: 0 }), 1) })
	return { request, client }
}

const call = (c: ReturnType<typeof clientFailing>["client"]) =>
	c.request({ method: "eth_call", params: [{ to: "0x0000000000000000000000000000000000000001" }, "latest"] })

describe("lagging-backend retries", () => {
	it("retries a lagging backend's exact answers three times, then rejects with the fourth failure as the read threw it", async () => {
		const ok = clientFailing(NOT_FOUND, BEYOND_HEAD, HASH_NOT_FOUND)
		expect(await call(ok.client)).toBe("0x")
		expect(ok.request).toHaveBeenCalledTimes(LAGGING_RETRIES + 1)

		const failing = clientFailing(NOT_FOUND, NOT_FOUND, NOT_FOUND, BEYOND_HEAD)
		await expect(call(failing.client)).rejects.toMatchObject({ code: BEYOND_HEAD.code, details: BEYOND_HEAD.message })
		expect(failing.request).toHaveBeenCalledTimes(LAGGING_RETRIES + 1)

		const thrown = [1, 2, 3, 4].map(() => new BlockNotServedError(7n))
		const read = vi.fn(async () => {
			throw thrown[read.mock.calls.length - 1]
		})
		await expect(retryLagging(1, read, isNotServed)).rejects.toBe(thrown[3])
		expect(read).toHaveBeenCalledTimes(LAGGING_RETRIES + 1)
	})

	it("keeps each error kind with one owner: the typed error is not a provider answer, nor the reverse", async () => {
		const typed = vi.fn(async () => {
			throw new BlockNotServedError(7n)
		})
		await expect(retryLagging(1, typed)).rejects.toBeInstanceOf(BlockNotServedError)
		const provider = vi.fn(async () => {
			throw NOT_FOUND
		})
		await expect(retryLagging(1, provider, isNotServed)).rejects.toBe(NOT_FOUND)
		expect([typed.mock.calls.length, provider.mock.calls.length]).toEqual([1, 1])
	})

	it.each([
		["another resource-not-found message", { code: -32001, message: "resource not found" }],
		["a message that only starts like a lagging one", { code: -32001, message: "block not found for an unrelated validation test" }],
		["a head message without its numbers", { code: -32602, message: "block range extends beyond current head block" }],
		["another invalid-params message", { code: -32602, message: "invalid argument 0: hex string has odd length" }],
		["a lagging message under another code", { code: -32000, message: "block not found: 0xba826f" }],
		["geth's own header error, not cited", { code: -32000, message: "header not found" }],
		["a lagging message with no code", new Error("block not found: 0xba826f")],
		["a lagging message with text before it", { code: -32001, message: `upstream: ${NOT_FOUND.message}` }],
		["a lagging message with text after it", { code: -32001, message: `${NOT_FOUND.message}; try later` }],
		["a head message with text before it", { code: -32602, message: `upstream: ${BEYOND_HEAD.message}` }],
		["a head message with text after it", { code: -32602, message: `${BEYOND_HEAD.message} (pruned)` }],
		["a message that is not a string", { code: -32001, message: { toString: () => NOT_FOUND.message } }],
	])("does not retry %s", async (_, answer) => {
		const t = clientFailing(answer)
		await expect(call(t.client)).rejects.toBeDefined()
		expect(t.request).toHaveBeenCalledOnce()
	})

	it("never retries a send, even on a lagging answer", async () => {
		const t = clientFailing(NOT_FOUND)
		await expect(t.client.request({ method: "eth_sendRawTransaction", params: ["0x01"] })).rejects.toBeDefined()
		expect(t.request).toHaveBeenCalledOnce()
	})

	it("reads the answer by shape on another copy of viem's error chain", () => {
		const foreign = foreignError(
			["ContractFunctionExecutionError"],
			["ResourceNotFoundRpcError", { code: -32001, details: NOT_FOUND.message }],
		)
		expect(isLagging(foreign)).toBe(true)
		expect(isLagging(foreignError(["ResourceNotFoundRpcError", { code: -32001, details: "resource not found" }]))).toBe(false)
	})

	it("reads the message when there are no details, walks eight links of a chain and no more, and stops at a null cause", () => {
		expect(isLagging({ ...NOT_FOUND })).toBe(true)
		const chain = (links: number) =>
			foreignError(...Array.from({ length: links - 1 }, () => ["Wrapper"] as [string]), ["Rpc", NOT_FOUND])
		expect(isLagging(chain(8))).toBe(true)
		expect(isLagging(chain(9))).toBe(false)
		expect(isLagging({ code: 1, message: "x", cause: null })).toBe(false)
	})

	it("waits the interval between retries", async () => {
		vi.useFakeTimers()
		onTestFinished(() => {
			vi.useRealTimers()
		})
		const at: number[] = []
		const read = async () => {
			at.push(Date.now())
			if (at.length < 3) throw NOT_FOUND
			return "ok"
		}
		const result = retryLagging(40, read)
		await vi.runAllTimersAsync()
		expect(await result).toBe("ok")
		expect(at.slice(1).map((t, i) => t - at[i]!)).toEqual([40, 40])
	})
})

/**
 * testnet's `reread` takes these words, in an error's message or details anywhere along its cause chain, for a backend
 * that lacks the block a read named, and reads again. A copy: a change to that pattern is checked here by hand.
 */
const REREAD_MISSING_BLOCK =
	/block not found|header (?:for hash \S+ )?not found|unknown block|not currently canonical|non-?canonical|block at (?:hash|number) \S+ could not be found/i

it("reads an eth_getLogs answer over l1-http's cap once, as neither a lagging backend's nor a missing block's", async () => {
	const servers = rpcServers()
	onTestFinished(() => servers.close())
	let requests = 0
	const url = await servers.serve((_, res) => {
		requests++
		res.writeHead(200, { "content-type": "application/json", "content-length": String(11 * 1024 * 1024) }).write("{")
	})
	const client = createPublicClient({ transport: laggingTolerant(boundedHttp(url, { timeout: 10_000 }), 1), ccipRead: false })
	const err = await client.getLogs({ fromBlock: 1n, toBlock: 1_000n }).catch((e: unknown) => e)
	expect(err).toMatchObject({ code: -32602 })
	expect(isLagging(err)).toBe(false)
	expect(requests).toBe(1)
	for (let c: unknown = err; typeof c === "object" && c !== null; c = (c as { cause?: unknown }).cause) {
		const { name, message, details } = c as { name?: unknown; message?: unknown; details?: unknown }
		expect(name).not.toBe("BlockNotFoundError")
		expect(`${String(message)} ${String(details)}`).not.toMatch(REREAD_MISSING_BLOCK)
	}
})
