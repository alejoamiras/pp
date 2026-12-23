import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { L1_LOG_WINDOW } from "@pp/l1-http"
import { encodeAbiParameters, encodeEventTopics, type Hash, type Hex, toHex } from "viem"
import { expect, it, onTestFinished } from "vitest"
import { POOL_VAULT_EVENTS_ABI } from "../../src/abi.ts"
import { openPoolClient } from "../../src/client.ts"
import type { PoolConfig } from "../../src/types.ts"
import { spendFixture } from "../support/spend-fixture.ts"
import { anvilAccount, derivationSignature } from "../support/users.ts"

const VAULT = "0x9fe46736679d2d9a65f0992f2272de9f3c7fa6e0"
const ANYONE = "0x0000000000000000000000000000000000000002"
const SPEND_TX = toHex(0x5e7dn, { size: 32 })
const DEPLOY = 1_000n
const SPEND_BLOCK = DEPLOY + 2_400n
const HEAD = DEPLOY + 2_999n

type Request = { method: string; params: unknown[] }

/** The vault's two logs a spend emits, as an endpoint answers them, in the spend's transaction and block. */
function spendLogs(nullifier: bigint, change: bigint, nd: { hint: Hex; data: Hex }) {
	const at = { blockNumber: toHex(SPEND_BLOCK), blockHash: toHex(SPEND_BLOCK, { size: 32 }), transactionHash: SPEND_TX }
	const log = (i: number, topics: Hex[], data: Hex) => ({
		...at,
		address: VAULT,
		topics,
		data,
		logIndex: toHex(i),
		transactionIndex: "0x0",
		removed: false,
	})
	return [
		log(
			0,
			encodeEventTopics({ abi: POOL_VAULT_EVENTS_ABI, eventName: "Transacted", args: { asset: ANYONE, caller: ANYONE } }) as Hex[],
			encodeAbiParameters([{ type: "uint256[]" }, { type: "uint256[]" }, { type: "uint256" }], [[change], [nullifier], 0n]),
		),
		log(
			1,
			encodeEventTopics({ abi: POOL_VAULT_EVENTS_ABI, eventName: "Note", args: { hint: nd.hint } }) as Hex[],
			encodeAbiParameters([{ type: "bytes" }], [nd.data]),
		),
	]
}

/** The spend's receipt, as an endpoint answers `eth_getTransactionReceipt` for {@link SPEND_TX}. */
const receiptOf = (logs: ReturnType<typeof spendLogs>) => ({
	...logs[0],
	logs,
	status: "0x1",
	from: ANYONE,
	to: VAULT,
	gasUsed: "0x1",
	cumulativeGasUsed: "0x1",
	effectiveGasPrice: "0x1",
	logsBloom: `0x${"0".repeat(512)}`,
	contractAddress: null,
	type: "0x2",
})

/** What the chain answers each method with: the spend's receipt by hash, its Transacted log to the window holding it. */
const answers = (logs: ReturnType<typeof spendLogs>): Record<string, (params: unknown[]) => unknown> => ({
	eth_chainId: () => toHex(31337),
	eth_blockNumber: () => toHex(HEAD),
	eth_getTransactionReceipt: ([hash]) => (hash === SPEND_TX ? receiptOf(logs) : null),
	eth_getLogs: ([filter]) => {
		const { fromBlock, toBlock } = filter as { fromBlock: Hex; toBlock: Hex }
		return BigInt(fromBlock) <= SPEND_BLOCK && SPEND_BLOCK <= BigInt(toBlock) ? logs.slice(0, 1) : []
	},
})

/**
 * A chain over loopback HTTP whose vault holds one spend, in {@link SPEND_TX} at {@link SPEND_BLOCK}, and a pool client
 * on it. Records every request after the client opens.
 */
async function chain(logs: ReturnType<typeof spendLogs>) {
	const requests: Request[] = []
	const answer = answers(logs)
	const server = createServer((req, res) => {
		let body = ""
		req.on("data", (c) => {
			body += c
		})
		req.on("end", () => {
			const { id, method, params } = JSON.parse(body) as { id: number } & Request
			requests.push({ method, params })
			const result = answer[method]?.(params) ?? null
			res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }))
		})
	})
	await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok))
	onTestFinished(() => new Promise<void>((ok) => server.close(() => ok())))
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	const pool: PoolConfig = {
		chainId: 31337,
		l1Rpc: url,
		poolVault: VAULT,
		entrypoint: "0x0000000000000000000000000000000000000003",
		aspRegistry: "0x0000000000000000000000000000000000000004",
		keystore: "0x0000000000000000000000000000000000000005",
		asset: "0x0000000000000000000000000000000000000006",
		deployBlock: DEPLOY,
		aspApiUrl: "http://127.0.0.1:9",
	}
	const client = await openPoolClient({
		pool,
		l1Address: anvilAccount(13).address,
		signature: await derivationSignature(13),
		artifacts: { kind: "gateway", urls: ["http://127.0.0.1:9"] },
	})
	requests.length = 0
	return { client, requests }
}

it("opens a spend's change from its own transaction's receipt alone, and never scans the vault for it", async () => {
	const { spend } = await spendFixture()
	const [nd] = spend.noteData
	const { client, requests } = await chain(spendLogs(spend.nullifier, spend.change.commitment, nd!))
	expect(await client.changeOpening(spend.nullifier, SPEND_TX)).toEqual(spend.change)
	expect(requests.map((r) => r.method)).toEqual(["eth_getTransactionReceipt"])
	// A transaction that is not the spend's is refused as it is, with no scan behind it.
	const other = toHex(0xbadn, { size: 32 }) as Hash
	await expect(client.changeOpening(spend.nullifier + 1n, SPEND_TX)).rejects.toMatchObject({ code: "NULLIFIER_NOT_FOUND" })
	await expect(client.changeOpening(spend.nullifier, other)).rejects.toMatchObject({ name: "TransactionReceiptNotFoundError" })
	expect(requests.filter((r) => r.method === "eth_getLogs")).toEqual([])
})

it("with only the nullifier, finds the spend by scanning the vault from its deploy block, one window a request", async () => {
	const { spend } = await spendFixture()
	const [nd] = spend.noteData
	const { client, requests } = await chain(spendLogs(spend.nullifier, spend.change.commitment, nd!))
	expect(await client.changeOpening(spend.nullifier)).toEqual(spend.change)
	const ranges = requests
		.filter((r) => r.method === "eth_getLogs")
		.map((r) => (r.params as [{ fromBlock: Hex; toBlock: Hex }])[0])
		.map(({ fromBlock, toBlock }) => [BigInt(fromBlock), BigInt(toBlock)])
	expect(ranges).toEqual([
		[DEPLOY, DEPLOY + L1_LOG_WINDOW - 1n],
		[DEPLOY + L1_LOG_WINDOW, DEPLOY + 2n * L1_LOG_WINDOW - 1n],
		[DEPLOY + 2n * L1_LOG_WINDOW, HEAD],
	])
})
