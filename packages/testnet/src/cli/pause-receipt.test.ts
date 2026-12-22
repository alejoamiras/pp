import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { type GuardianL1, type GuardianWallet, pauseEntries } from "@pp/bridge-core/deploy"
import { type Hex, keccak256, pad, parseTransaction, toHex } from "viem"
import { generatePrivateKey, privateKeyToAddress } from "viem/accounts"
import { afterEach, expect, it } from "vitest"
import type { TestnetDeployment } from "../schema"
import { clientsOf } from "./common"
import { l1Sender } from "./wallet"

const CHAIN = 11155111
const FACTORY = "0x00000000000000000000000000000000000000fa"
const GUARDIAN = "0x00000000000000000000000000000000000000aa"
const hashAt = (n: number) => pad(toHex(n), { size: 32 })
const FAST = { timing: { receiptTimeoutMs: 1000, pollingIntervalMs: 1 }, waits: { stallMs: 5000, finalityMs: 5000 } }

/** A successful receipt for `hash` in block 10. */
const minedAt10 = (hash: unknown) => ({
	transactionHash: hash,
	blockHash: hashAt(10),
	blockNumber: "0xa",
	transactionIndex: "0x0",
	from: GUARDIAN,
	to: FACTORY,
	cumulativeGasUsed: "0x5208",
	gasUsed: "0x5208",
	effectiveGasPrice: "0x1",
	logs: [],
	logsBloom: `0x${"00".repeat(256)}`,
	status: "0x1",
	type: "0x2",
	contractAddress: null,
})

let server: Server | undefined
afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())))

/** An answer the endpoint gives as a JSON-RPC error. */
class RpcError {
	constructor(readonly message: string) {}
}

/** A JSON-RPC endpoint on port 0 that answers each request's method and first parameter as `answer` says. */
async function endpoint(answer: (method: string, first: unknown) => unknown): Promise<string> {
	server = createServer((req, res) => {
		let raw = ""
		req.on("data", (c) => {
			raw += c
		})
		req.on("end", () => {
			const { id, method, params } = JSON.parse(raw) as { id: number; method: string; params?: unknown[] }
			const a = answer(method, params?.[0])
			const payload = a instanceof RpcError ? { error: { code: -32000, message: a.message } } : { result: a }
			res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, ...payload }))
		})
	})
	await new Promise<void>((r) => server?.listen(0, "127.0.0.1", r))
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

// The pause reads an absent receipt by viem's error class. The testnet's own client must throw the class
// bridge-core's pause checks: with two copies of viem, null answers would read as failed, and never as taken.
it("reads the testnet client's null receipts as absent: four of them count a taken nonce as taken", async () => {
	const sends: Hex[] = []
	let receiptReads = 0
	const url = await endpoint((method, hash) => {
		if (method !== "eth_getTransactionReceipt") throw new Error(`unexpected ${method}`)
		receiptReads++
		return hash === sends[1] ? minedAt10(hash) : null
	})
	const { l1: client } = clientsOf({ network: { l1Rpc: url, aztecNode: "http://127.0.0.1:9" } } as TestnetDeployment)
	let latest = 5
	const l1 = {
		getChainId: async () => CHAIN,
		estimateFeesPerGas: async () => ({ maxFeePerGas: 100n, maxPriorityFeePerGas: 10n }),
		estimateGas: async () => 30_000n,
		getTransactionCount: async () => latest,
		getBlock: async (q: { blockNumber?: bigint }) => ({ number: q.blockNumber ?? 10n, hash: hashAt(Number(q.blockNumber ?? 10n)) }),
		readContract: async (q: { blockHash?: Hex }) => q.blockHash !== undefined,
		getTransactionReceipt: client.getTransactionReceipt,
	} as unknown as GuardianL1
	const guardian = {
		account: { address: GUARDIAN, type: "local" },
		chain: { id: CHAIN },
		getChainId: async () => CHAIN,
		prepareTransactionRequest: async (r: { nonce?: number }) => ({ ...r, nonce: r.nonce ?? latest }),
		signTransaction: async (r: { nonce: number; data: Hex }) => toHex(`${r.nonce}:${r.data}`),
		sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: Hex }) => {
			sends.push(keccak256(serializedTransaction))
			if (sends.length > 1) return sends[1]
			latest = 6
			throw new Error("nonce too low")
		},
	} as unknown as GuardianWallet
	const r = await pauseEntries({ chainId: CHAIN, l1, factory: FACTORY }, guardian, FAST)
	expect([r.nonce, r.hash, sends.length, receiptReads]).toEqual([6, sends[1], 2, 5])
})

/**
 * `pauseEntries` through the guardian's real wallet and send path, over an endpoint that answers "nonce too low" to
 * every send `takes` refuses and admits the rest; the counts it reads are `count()`. Returns every raw send the
 * endpoint got, each nonce signed, and the outcome.
 */
async function throughSendPath(count: () => number, takes: (nonce: number, sends: number) => boolean) {
	const raws: Hex[] = []
	let admitted: Hex | undefined
	const send = (raw: Hex) => {
		raws.push(raw)
		if (!takes(parseTransaction(raw).nonce as number, raws.length)) return new RpcError("nonce too low")
		admitted = keccak256(raw)
		return admitted
	}
	const url = await endpoint((method, first) => {
		if (method === "eth_chainId") return toHex(CHAIN)
		if (method === "eth_sendRawTransaction") return send(first as Hex)
		const own = first === admitted
		if (method === "eth_getTransactionByHash") return own ? { hash: admitted } : null
		if (method === "eth_getTransactionReceipt") return own ? minedAt10(first) : null
		throw new Error(`unexpected ${method}`)
	})
	const d = { network: { l1Rpc: url, l1ChainId: CHAIN, aztecNode: "http://127.0.0.1:9" } } as TestnetDeployment
	const key = generatePrivateKey()
	const l1 = {
		getChainId: async () => CHAIN,
		estimateFeesPerGas: async () => ({ maxFeePerGas: 100n, maxPriorityFeePerGas: 10n }),
		estimateGas: async () => 30_000n,
		getTransactionCount: async () => count(),
		getBlock: async (q: { blockNumber?: bigint }) => ({ number: q.blockNumber ?? 10n, hash: hashAt(Number(q.blockNumber ?? 10n)) }),
		readContract: async (q: { blockHash?: Hex }) => q.blockHash !== undefined,
		getTransactionReceipt: clientsOf(d).l1.getTransactionReceipt,
	} as unknown as GuardianL1
	const { wallet, path } = l1Sender(d, key, "guardian", privateKeyToAddress(key))
	const signed: number[] = []
	const out = await pauseEntries({ chainId: CHAIN, l1, factory: FACTORY }, wallet as unknown as GuardianWallet, {
		...FAST,
		onSigned: (s) => signed.push(s.nonce),
	}).catch((e: unknown) => e)
	path.close()
	return { hashes: raws.map((r) => keccak256(r)), signed, out }
}

// A nonce another transaction took gets no second signature from this run: while the counts still name it, the same
// bytes go again, which a reorg that freed it lets land and lagging counts see refused.
it("sends one signed pause three times while the counts stay at a nonce another transaction took", async () => {
	const { hashes, signed, out } = await throughSendPath(
		() => 5,
		() => false,
	)
	expect([signed, hashes.length, new Set(hashes).size, out]).toMatchObject([
		[5],
		3,
		1,
		{ code: "PAUSE_UNCONFIRMED", nonce: 5, hash: hashes[0], reason: "another transaction took the last send's nonce, after 3 sends" },
	])
})

it("ends paused on the same bytes once the nonce another transaction took is free again", async () => {
	const { hashes, signed, out } = await throughSendPath(
		() => 5,
		(_, sends) => sends > 1,
	)
	expect([signed, hashes, out]).toMatchObject([[5], [hashes[0], hashes[0]], { nonce: 5, hash: hashes[0] }])
})

it("signs a new pause at the next nonce once the counts pass the one another transaction took", async () => {
	let reads = 0
	const { hashes, signed, out } = await throughSendPath(
		() => (++reads > 2 ? 6 : 5),
		(nonce) => nonce === 6,
	)
	expect([signed, hashes.length, new Set(hashes).size, out]).toMatchObject([[5, 6], 2, 2, { nonce: 6, hash: hashes[1] }])
})
