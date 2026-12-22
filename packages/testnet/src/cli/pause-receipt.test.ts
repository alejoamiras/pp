import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { type GuardianL1, type GuardianWallet, pauseEntries } from "@pp/bridge-core/deploy"
import { type Hex, keccak256, pad, toHex } from "viem"
import { generatePrivateKey, privateKeyToAddress } from "viem/accounts"
import { afterEach, expect, it } from "vitest"
import type { TestnetDeployment } from "../schema"
import { clientsOf } from "./common"
import { l1Wallet } from "./wallet"

const CHAIN = 11155111
const FACTORY = "0x00000000000000000000000000000000000000fa"
const GUARDIAN = "0x00000000000000000000000000000000000000aa"
const hashAt = (n: number) => pad(toHex(n), { size: 32 })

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
		if (hash !== sends[1]) return null
		return {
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
		}
	})
	const { l1: client } = clientsOf({ network: { l1Rpc: url, aztecNode: "http://127.0.0.1:9" } } as TestnetDeployment)
	let latest = 5
	const l1 = {
		getChainId: async () => CHAIN,
		estimateFeesPerGas: async () => ({ maxFeePerGas: 100n, maxPriorityFeePerGas: 10n }),
		estimateGas: async () => 30_000n,
		// At the finalized header's hash, the count past the pause that mined at 6.
		getTransactionCount: async (q: { blockHash?: Hex }) => (q.blockHash ? latest + 1 : latest),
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
	const r = await pauseEntries({ chainId: CHAIN, l1, factory: FACTORY }, guardian, {
		timing: { receiptTimeoutMs: 1000, pollingIntervalMs: 1 },
		waits: { stallMs: 5000, finalityMs: 5000 },
	})
	expect([r.nonce, r.hash, sends.length, receiptReads]).toEqual([6, sends[1], 2, 5])
})

// Counts that stay below a nonce another transaction took sign every pause there; each one's bytes differ, and the
// guardian's send path must let each go out once the last lost the nonce without its bytes leaving.
it("sends all three pauses through the guardian's send path while its counts lag below a nonce already taken", async () => {
	const raws: Hex[] = []
	const url = await endpoint((method, first) => {
		if (method === "eth_chainId") return toHex(CHAIN)
		if (method === "eth_getTransactionByHash" || method === "eth_getTransactionReceipt") return null
		if (method !== "eth_sendRawTransaction") throw new Error(`unexpected ${method}`)
		raws.push(first as Hex)
		return new RpcError("nonce too low")
	})
	const d = { network: { l1Rpc: url, l1ChainId: CHAIN, aztecNode: "http://127.0.0.1:9" } } as TestnetDeployment
	const key = generatePrivateKey()
	const l1 = {
		getChainId: async () => CHAIN,
		estimateFeesPerGas: async () => ({ maxFeePerGas: 100n, maxPriorityFeePerGas: 10n }),
		estimateGas: async () => 30_000n,
		getTransactionCount: async () => 5,
		readContract: async () => false,
		getTransactionReceipt: clientsOf(d).l1.getTransactionReceipt,
	} as unknown as GuardianL1
	const guardian = l1Wallet(d, key, "guardian", privateKeyToAddress(key)) as unknown as GuardianWallet
	const signed: number[] = []
	const e = await pauseEntries({ chainId: CHAIN, l1, factory: FACTORY }, guardian, {
		timing: { receiptTimeoutMs: 1000, pollingIntervalMs: 1 },
		waits: { stallMs: 5000, finalityMs: 5000 },
		onSigned: (s) => signed.push(s.nonce),
	}).catch((x: unknown) => x)
	expect([e, signed, new Set(raws.map((r) => keccak256(r))).size]).toMatchObject([
		{ code: "PAUSE_UNCONFIRMED", nonce: 5, reason: "another transaction took the last send's nonce, after 3 sends" },
		[5, 5, 5],
		3,
	])
})
