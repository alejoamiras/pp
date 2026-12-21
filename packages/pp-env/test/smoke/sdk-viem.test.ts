import { expect, test } from "bun:test"
import { readFileSync, realpathSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { createWalletClient, getAddress, http, parseAbiItem, toEventSelector, toHex } from "viem"
import { MerkleService, PoseidonHashService, ViemRPCInteractor } from "#ppv2/evm-sdk"
import { privateKeyToAccount } from "viem/accounts"
import { foundry } from "viem/chains"
import { contracts } from "../../src/client/pool.ts"
import { SDK_VIEM_PATH, sdkViemBuild } from "../../src/client/sdk-viem.ts"
import { checkout } from "../../src/env/checkout.ts"
import { anvilKey, USER_INDEX } from "../../src/env/harness/anvil.ts"

// The SDK recovers from a refused range and from a rate limit only for errors of its own viem's classes
// (`instanceof`), so pp-env's client must be built from that same copy.
const sdkDist = fileURLToPath(import.meta.resolve("#ppv2/evm-sdk"))
const sdkViemPath = realpathSync(Bun.resolveSync("viem", dirname(sdkDist)))
const sdkViem = (await import(sdkViemPath)) as typeof import("viem")
/** The SDK's own test of an error (private in its types): whether it splits the range. */
const sdkChecks = ViemRPCInteractor as unknown as { isProviderLimitError(e: unknown): boolean }

const addr = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`)
const deployBlock = 5_000_000n
const CAP = 250n

type Answer = "served" | "refused" | "429" | "-32005" | "over-cap"
type Stub = {
	tooMany?: number
	retryAfter?: string
	limitExceeded?: boolean
	overCapWiderThan?: bigint
	logs?: (from: bigint, to: bigint) => object[]
}

/** An answer one byte past `@pp/l1-http`'s 10 MiB cap on a range's logs; never parsed. */
const OVER_CAP_BODY = new Uint8Array(10 * 1024 * 1024 + 1)

/**
 * A JSON-RPC chain that refuses log ranges wider than {@link CAP} with -32602. It answers the first `tooMany` log
 * reads with a 429 (with `retryAfter` as its Retry-After), or, with `limitExceeded`, every log read with -32005; a range
 * wider than `overCapWiderThan` gets an answer over the cap; a range it serves holds `logs` of that range.
 */
function cappedChain(o: Stub = {}) {
	const served: [bigint, bigint][] = []
	const reads: { at: number; answer: Answer }[] = []
	const count = (answer: Answer) => reads.filter((r) => r.answer === answer).length
	const logs = ([filter]: [{ fromBlock: string; toBlock: string }]): [Answer, Response | object] => {
		if (count("429") < (o.tooMany ?? 0))
			return ["429", new Response("rate limited", { status: 429, headers: o.retryAfter ? { "retry-after": o.retryAfter } : {} })]
		if (o.limitExceeded) return ["-32005", { error: { code: -32005, message: "limit exceeded" } }]
		const from = BigInt(filter.fromBlock)
		const to = BigInt(filter.toBlock)
		if (to - from + 1n > (o.overCapWiderThan ?? to - from + 1n))
			return ["over-cap", new Response(OVER_CAP_BODY, { headers: { "content-type": "application/json" } })]
		if (to - from + 1n > CAP) return ["refused", { error: { code: -32602, message: "invalid params" } }]
		served.push([from, to])
		return ["served", { result: o.logs?.(from, to) ?? [] }]
	}
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const { id, method, params } = (await req.json()) as { id: number; method: string; params?: unknown[] }
			const reply = (body: object) => Response.json({ jsonrpc: "2.0", id, ...body })
			if (method === "eth_chainId") return reply({ result: toHex(foundry.id) })
			if (method === "eth_blockNumber") return reply({ result: toHex(deployBlock + 10_000n) })
			if (method !== "eth_getLogs") return reply({ error: { code: -32601, message: method } })
			const [answer, body] = logs(params as [{ fromBlock: string; toBlock: string }])
			reads.push({ at: performance.now(), answer })
			return body instanceof Response ? body : reply(body)
		},
	})
	const rpcUrl = `http://127.0.0.1:${server.port}`
	const config = {
		rpcUrl,
		chainId: foundry.id,
		deployment: { pool: addr(1), entrypoint: addr(2), keystore: addr(3), aspRegistry: addr(4), deployBlock },
		aspUrl: rpcUrl,
		circuitsDir: checkout().circuits,
	}
	const wallet = createWalletClient({ chain: foundry, transport: http(rpcUrl), account: privateKeyToAccount(anvilKey(USER_INDEX)) })
	return { served, reads, count, config, wallet, stop: () => server.stop(true) }
}

type Chain = ReturnType<typeof cappedChain>
const contractsOn = async (chain: Chain) =>
	contracts(chain.config, chain.wallet, new MerkleService({ hashService: await PoseidonHashService.create() }))
/** The vault's deposits over `blocks` blocks from the deploy block: one log window of the SDK's scan. */
const depositsOver = async (chain: Chain, blocks: bigint) =>
	(await contractsOn(chain)).poolVaultInteractor.getDepositedEvents(toHex(deployBlock), toHex(deployBlock + blocks - 1n))
/** From the stub's first log read until now: the reads' cost, without the client's setup or Poseidon's start. */
const sinceFirstRead = (chain: Chain) => performance.now() - (chain.reads[0]?.at ?? Number.NaN)

test("pp-env's SDK-facing viem is the module the SDK's build imports", () => {
	expect(realpathSync(SDK_VIEM_PATH)).toBe(sdkViemPath)
	expect(sdkViemBuild).toBe(sdkViem as never)
	expect((sdkViemBuild as unknown as typeof sdkViem).InvalidParamsRpcError).toBe(sdkViem.InvalidParamsRpcError)
})

test("the SDK's viem maps its entry in the shape sdk-viem.ts reads", () => {
	const manifest = JSON.parse(readFileSync(join(dirname(dirname(sdkViemPath)), "package.json"), "utf8"))
	expect(Object.keys(manifest.exports["."])).toEqual(["types", "import", "default"])
	expect(manifest.exports["."].import).toBe("./_esm/index.js")
})

test("a range the node refuses with -32602 reaches the SDK as an error it splits on", async () => {
	const chain = cappedChain()
	try {
		const { rpcInteractor } = await contractsOn(chain)
		const events = [parseAbiItem("event Deposited(uint256 value)")] as never
		const read = rpcInteractor.getLogs({ address: addr(1), events, fromBlock: deployBlock, toBlock: deployBlock + 999n })
		const err = await read.then(
			() => undefined,
			(e: unknown) => e,
		)
		expect(err).toBeDefined()
		expect(sdkChecks.isProviderLimitError(err)).toBe(true)
	} finally {
		await chain.stop()
	}
})

test("the SDK splits a refused log window until the node serves it, covering the span once", async () => {
	const chain = cappedChain()
	try {
		await depositsOver(chain, 2_000n)
		expect(chain.count("refused")).toBeGreaterThanOrEqual(1)
		const ranges = chain.served.toSorted(([a], [b]) => (a < b ? -1 : 1))
		expect(ranges.every(([from, to]) => to - from + 1n <= CAP)).toBe(true)
		expect(ranges[0]?.[0]).toBe(deployBlock)
		expect(ranges.at(-1)?.[1]).toBe(deployBlock + 1_999n)
		expect(ranges.every(([from], i) => i === 0 || from === (ranges[i - 1]?.[1] ?? 0n) + 1n)).toBe(true)
	} finally {
		await chain.stop()
	}
})

test("a full block's logs always fit: the SDK splits a two-block answer past 10 MiB and reads each block whole", async () => {
	const event = parseAbiItem("event Deposited(uint256 value)")
	const log = (block: bigint, i: number) => ({
		address: addr(1),
		topics: [toEventSelector(event)],
		data: toHex(i, { size: 32 }),
		blockNumber: toHex(block),
		transactionHash: toHex(block, { size: 32 }),
		transactionIndex: "0x0",
		blockHash: toHex(block + 1n, { size: 32 }),
		logIndex: toHex(i),
		removed: false,
	})
	const count = Math.ceil((10 * 1024 * 1024 + 64 * 1024) / JSON.stringify(log(deployBlock, 0)).length)
	const to = deployBlock + 1n
	const blocks = [deployBlock, to].map((b) => ({ b, logs: Array.from({ length: count }, (_, i) => log(b, i)) }))
	const chain = cappedChain({ logs: (from, upTo) => blocks.filter(({ b }) => from <= b && b <= upTo).flatMap(({ logs }) => logs) })
	try {
		const { rpcInteractor } = await contractsOn(chain)
		const read = rpcInteractor.getLogsPaginated({ address: addr(1), events: [event] as never, fromBlock: deployBlock, toBlock: to })
		const blockOf = ((await read) as { blockNumber: string }[]).map((l) => l.blockNumber)
		expect(blockOf).toEqual([...Array(count).fill(toHex(deployBlock)), ...Array(count).fill(toHex(to))])
		expect(chain.served).toEqual([
			[deployBlock, to],
			[deployBlock, deployBlock],
			[to, to],
		])
	} finally {
		await chain.stop()
	}
})

test("the SDK splits a log window answered over l1-http's cap, which it asks for once", async () => {
	const chain = cappedChain({ overCapWiderThan: 500n })
	try {
		await depositsOver(chain, 1_000n)
		expect(chain.count("over-cap")).toBe(1)
		const ranges = chain.served.toSorted(([a], [b]) => (a < b ? -1 : 1))
		expect(ranges[0]?.[0]).toBe(deployBlock)
		expect(ranges.at(-1)?.[1]).toBe(deployBlock + 999n)
		expect(ranges.every(([from], i) => i === 0 || from === (ranges[i - 1]?.[1] ?? 0n) + 1n)).toBe(true)
	} finally {
		await chain.stop()
	}
})

test(
	"the SDK waits out a rate limit that outlasts the transport's retry",
	async () => {
		const chain = cappedChain({ tooMany: 4 })
		try {
			await depositsOver(chain, 100n)
			expect(chain.served).toEqual([[deployBlock, deployBlock + 99n]])
			expect(chain.count("429")).toBe(4)
			const lastLimited = chain.reads.filter((r) => r.answer === "429").at(-1)?.at ?? Number.NaN
			const served = chain.reads.find((r) => r.answer === "served")?.at ?? Number.NaN
			// The transport's own retry waits 150 ms; only the SDK's wait (1 s, then 2 s) spans this gap.
			expect(served - lastLimited).toBeGreaterThanOrEqual(900)
		} finally {
			await chain.stop()
		}
	},
	{ timeout: 15_000 },
)

test(
	"a persistent 429 costs a log window 8 requests and under 9 s",
	async () => {
		const chain = cappedChain({ tooMany: Number.POSITIVE_INFINITY })
		try {
			const err = await depositsOver(chain, 100n).then(
				() => undefined,
				(e: unknown) => e,
			)
			const ms = sinceFirstRead(chain)
			expect(err).toBeDefined()
			// 4 SDK attempts of 2 requests: 4 × 150 ms of transport backoff and 1 + 2 + 3 s of the SDK's, 6.6 s in all
			// (16 requests and 10.2 s at viem's 3 retries).
			expect(chain.count("429")).toBe(8)
			expect(ms).toBeLessThan(9_000)
		} finally {
			await chain.stop()
		}
	},
	{ timeout: 30_000 },
)

test(
	"a Retry-After of an hour holds the transport's retry for 5 s at most",
	async () => {
		const chain = cappedChain({ tooMany: 1, retryAfter: "3600" })
		try {
			await depositsOver(chain, 100n)
			expect(chain.reads.map((r) => r.answer)).toEqual(["429", "served"])
			const [limited, served] = chain.reads.map((r) => r.at) as [number, number]
			// The clamped 5 s: not viem's 150 ms backoff, which a dropped header would leave, and not the hour.
			expect(served - limited).toBeGreaterThanOrEqual(4_500)
			expect(served - limited).toBeLessThan(7_000)
		} finally {
			await chain.stop()
		}
	},
	{ timeout: 15_000 },
)

test(
	"a persistent -32005 costs 2 requests a split, down to one block",
	async () => {
		const chain = cappedChain({ limitExceeded: true })
		try {
			const err = await depositsOver(chain, 100n).then(
				() => undefined,
				(e: unknown) => e,
			)
			const ms = sinceFirstRead(chain)
			expect(err).toBeDefined()
			// The SDK halves 100 blocks to 1 before it gives up (8 ranges); the transport retries -32005 once each after
			// 150 ms, 1.2 s in all (8.4 s at viem's 3 retries).
			expect(chain.count("-32005")).toBe(16)
			expect(ms).toBeLessThan(4_000)
		} finally {
			await chain.stop()
		}
	},
	{ timeout: 30_000 },
)
