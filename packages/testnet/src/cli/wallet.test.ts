import { L1_READ_TIMEOUT_MS } from "@pp/bridge-core/timing"
import { BOUNDED_HTTP_KEY } from "@pp/l1-http"
import { answerBlock, rpcServers } from "@pp/l1-http/testing"
import { createPublicClient, custom, toHex, type Transport, zeroAddress } from "viem"
import { afterEach, expect, it } from "vitest"
import { PAUSE_CEILING_WEI } from "../funding"
import type { TestnetDeployment } from "../schema"
import { l1Bounded, l1Chain, l1Read, l1Readers, type Pricing } from "./wallet"

let servers = rpcServers()
afterEach(async () => {
	await servers.close()
	servers = rpcServers()
})

it.each([
	["l1Read", l1Read],
	["l1Bounded", l1Bounded],
] as [string, (url: string) => Transport][])("%s carries the bounded transport's key at bridge-core's L1 read bound", (_, build) => {
	expect(build("http://127.0.0.1:9")({}).config).toMatchObject({ key: BOUNDED_HTTP_KEY, timeout: L1_READ_TIMEOUT_MS })
})

// l1Read carries every CLI's reads and the wallet's, a block read through laggingTolerant's retry here; l1Readers are
// the pause's readers of the other pinned URLs.
const READS: [string, (url: string) => Promise<unknown>][] = [
	["l1Read", (url) => createPublicClient({ transport: l1Read(url), ccipRead: false }).getBalance({ address: zeroAddress })],
	["l1Readers", (url) => l1Readers([url])[0]!.getTransactionCount({ address: zeroAddress })],
]

it.each(READS)("%s refuses a redirect: the endpoint it was sent to answers 307 and the target sees no request", async (_, read) => {
	let target = 0
	let asked = 0
	const to = await servers.serve(({ id }, res) => {
		target++
		answerBlock(res, id)
	})
	const from = await servers.serve((_req, res) => {
		asked++
		res.writeHead(307, { location: `${to}/` }).end()
	})
	await expect(read(from)).rejects.toMatchObject({ name: "HttpRequestError" })
	expect(asked).toBeGreaterThan(0)
	expect(target).toBe(0)
})

it("prices each estimate on the CLIs' chain from the blocks' tips: refused past the operational cap, a pause's clamped to its own", async () => {
	let base = 2_000_000_000n
	const answers = (): Record<string, unknown> => ({
		eth_chainId: toHex(11155111),
		eth_maxPriorityFeePerGas: "0x2",
		eth_getBlockByNumber: {
			number: "0x10",
			hash: `0x${"1".repeat(64)}`,
			timestamp: "0x1",
			baseFeePerGas: toHex(base),
			transactions: [],
		},
		eth_feeHistory: { oldestBlock: "0x1", baseFeePerGas: [toHex(base), toHex(base)], gasUsedRatio: [1], reward: [[toHex(10_000)]] },
	})
	const transport = custom({ request: async ({ method }: { method: string }) => answers()[method] })
	const d = { network: { l1ChainId: 11155111, l1Rpc: "http://127.0.0.1:9" } } as TestnetDeployment
	const estimate = (pricing?: Pricing) => createPublicClient({ chain: l1Chain(d, pricing), transport }).estimateFeesPerGas()
	const pause: Pricing = { cap: PAUSE_CEILING_WEI, over: "clamp" }
	await expect(estimate()).rejects.toMatchObject({ name: "FeeCapError" })
	// At the floor tip rather than the endpoint's 2 wei, with its headroom whole under the pause's 9 gwei.
	expect(await estimate(pause)).toEqual({ maxFeePerGas: 2n * base + 1_000_000n, maxPriorityFeePerGas: 1_000_000n })
	base = 12_000_000_000n
	expect(await estimate(pause)).toEqual({ maxFeePerGas: PAUSE_CEILING_WEI, maxPriorityFeePerGas: 1_000_000n })
})
