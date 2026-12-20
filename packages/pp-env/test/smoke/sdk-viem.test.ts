import { expect, test } from "bun:test"
import { realpathSync } from "node:fs"
import { dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { createWalletClient, getAddress, http, parseAbiItem, toHex } from "viem"
import { MerkleService, PoseidonHashService } from "#ppv2/evm-sdk"
import { privateKeyToAccount } from "viem/accounts"
import { foundry } from "viem/chains"
import { contracts } from "../../src/client/pool.ts"
import { checkout } from "../../src/env/checkout.ts"
import { anvilKey, USER_INDEX } from "../../src/env/harness/anvil.ts"

// The SDK recovers from a refused range and from a rate limit only for errors of its own viem's classes
// (`instanceof`), so pp-env's client must be built from that same copy.
const sdkDist = fileURLToPath(import.meta.resolve("#ppv2/evm-sdk"))
const sdkViemPath = realpathSync(Bun.resolveSync("viem", dirname(sdkDist)))
const sdkViem = (await import(sdkViemPath)) as typeof import("viem")

const addr = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`)
const deployBlock = 5_000_000n
const CAP = 250n

/** A JSON-RPC chain that refuses log ranges wider than {@link CAP} with -32602 and answers `tooMany` 429s first. */
function cappedChain(tooMany = 0) {
	const served: [bigint, bigint][] = []
	let limited = 0
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const { id, method, params } = (await req.json()) as { id: number; method: string; params?: unknown[] }
			const result = (r: unknown) => Response.json({ jsonrpc: "2.0", id, result: r })
			if (method === "eth_chainId") return result(toHex(foundry.id))
			if (method === "eth_blockNumber") return result(toHex(deployBlock + 10_000n))
			if (method !== "eth_getLogs") return Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: method } })
			if (limited < tooMany) {
				limited++
				return new Response("rate limited", { status: 429 })
			}
			const [filter] = params as [{ fromBlock: string; toBlock: string }]
			const from = BigInt(filter.fromBlock)
			const to = BigInt(filter.toBlock)
			if (to - from + 1n > CAP) return Response.json({ jsonrpc: "2.0", id, error: { code: -32602, message: "invalid params" } })
			served.push([from, to])
			return result([])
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
	return { served, config, wallet, stop: () => server.stop(true) }
}

const contractsOn = async (chain: ReturnType<typeof cappedChain>) =>
	contracts(chain.config, chain.wallet, new MerkleService({ hashService: await PoseidonHashService.create() }))
const vaultOf = async (chain: ReturnType<typeof cappedChain>) => (await contractsOn(chain)).poolVaultInteractor

test("pp-env's SDK-facing viem is the one the SDK's build imports", async () => {
	const { SDK_VIEM_PATH } = await import("../../src/client/sdk-viem.ts")
	expect(realpathSync(SDK_VIEM_PATH)).toBe(sdkViemPath)
})

test("a range the node refuses with -32602 reaches the SDK as its own viem's error class", async () => {
	const chain = cappedChain()
	try {
		const { rpcInteractor } = await contractsOn(chain)
		const events = [parseAbiItem("event Deposited(uint256 value)")] as never
		const read = rpcInteractor.getLogs({ address: addr(1), events, fromBlock: deployBlock, toBlock: deployBlock + 999n })
		const err = await read.then(
			() => undefined,
			(e: unknown) => e,
		)
		// What the SDK's own check reads: the transport's error, kept as the cause.
		expect((err as { cause?: unknown } | undefined)?.cause).toBeInstanceOf(sdkViem.InvalidParamsRpcError)
	} finally {
		await chain.stop()
	}
})

test("the SDK splits a refused log window until the node serves it, covering the span once", async () => {
	const chain = cappedChain()
	try {
		await (await vaultOf(chain)).getDepositedEvents(toHex(deployBlock), toHex(deployBlock + 1_999n))
		const ranges = chain.served.toSorted(([a], [b]) => (a < b ? -1 : 1))
		expect(ranges.every(([from, to]) => to - from + 1n <= CAP)).toBe(true)
		expect(ranges[0]?.[0]).toBe(deployBlock)
		expect(ranges.at(-1)?.[1]).toBe(deployBlock + 1_999n)
		expect(ranges.every(([from], i) => i === 0 || from === (ranges[i - 1]?.[1] ?? 0n) + 1n)).toBe(true)
	} finally {
		await chain.stop()
	}
})

test(
	"the SDK backs off a rate limit that outlasts the transport's own retries",
	async () => {
		// viem's transport retries a 429 three times; the fourth reaches the SDK, which waits and asks again.
		const chain = cappedChain(4)
		try {
			await (await vaultOf(chain)).getDepositedEvents(toHex(deployBlock), toHex(deployBlock + 99n))
			expect(chain.served).toEqual([[deployBlock, deployBlock + 99n]])
		} finally {
			await chain.stop()
		}
	},
	{ timeout: 15_000 },
)
