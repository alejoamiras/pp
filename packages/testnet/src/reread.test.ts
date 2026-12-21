import { MAX_LOGS_BODY_BYTES } from "@pp/l1-http"
import { rpcServers } from "@pp/l1-http/testing"
import { createPublicClient } from "viem"
import { describe, expect, it, onTestFinished } from "vitest"
import { l1Read } from "./cli/wallet"
import { LAG_POLLS, retryableRead, reread } from "./reread"

describe("a read pinned to a block hash", () => {
	it("re-reads only a block or header a backend lacks, at most LAG_POLLS times, and rethrows the last miss", async () => {
		let n = 0
		const miss = async () => {
			n++
			throw new Error("unknown block")
		}
		await expect(reread(miss, 0)).rejects.toThrow(/unknown block/)
		expect(n).toBe(LAG_POLLS)
		for (const [text, again] of [
			["execution reverted: block not found", false],
			["requested block 0x9b is not currently canonical", true],
			["timeout", false],
		] as const) {
			const err = Object.assign(new Error(text), text.startsWith("execution") ? { name: "ContractFunctionRevertedError" } : {})
			expect([text, retryableRead(err)]).toEqual([text, again])
		}
	})

	it("does not read again an eth_getLogs whose answer was over l1-http's cap, nor does the read transport", async () => {
		const servers = rpcServers()
		onTestFinished(() => servers.close())
		let requests = 0
		const url = await servers.serve((_, res) => {
			requests++
			res.writeHead(200, { "content-type": "application/json", "content-length": String(MAX_LOGS_BODY_BYTES + 1) }).write("{")
		})
		const l1 = createPublicClient({ transport: l1Read(url), ccipRead: false })
		let reads = 0
		const read = () => {
			reads++
			return l1.getLogs({ fromBlock: 1n, toBlock: 1_000n })
		}
		const err = await reread(read, 0).catch((e: unknown) => e)
		expect(err).toMatchObject({ code: -32602, details: "eth_getLogs answer over the client's 128 MiB cap" })
		expect(retryableRead(err)).toBe(false)
		expect([reads, requests]).toEqual([1, 1])
	})
})
