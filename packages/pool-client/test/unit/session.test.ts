import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { L1_LOG_WINDOW } from "@pp/l1-http"
import { createPublicClient, custom, encodeAbiParameters, http, type PublicClient, toEventSelector, toHex } from "viem"
import { expect, it, onTestFinished } from "vitest"
import { servedHeads } from "../../src/discovery.ts"
import { deriveKeys } from "../../src/keys.ts"
import { l1Transport } from "../../src/l1-transport.ts"
import { createArtifacts } from "../../src/runtime/artifacts.ts"
import { NoteStatus } from "../../src/sdk.ts"
import { createSession } from "../../src/session.ts"
import type { PoolConfig } from "../../src/types.ts"
import { anvilAccount, derivationSignature } from "../support/users.ts"

const nowhere = "http://127.0.0.1:9"
const pool: PoolConfig = {
	chainId: 31337,
	l1Rpc: nowhere,
	poolVault: "0x0000000000000000000000000000000000000001",
	entrypoint: "0x0000000000000000000000000000000000000002",
	aspRegistry: "0x0000000000000000000000000000000000000003",
	keystore: "0x0000000000000000000000000000000000000004",
	asset: "0x0000000000000000000000000000000000000005",
	deployBlock: 0n,
	aspApiUrl: nowhere,
}

// Vitest reports a handle left open by the SDK's construction as a failure to exit.
it("builds a read-only session with no wallet and without touching the network", async () => {
	const owner = anvilAccount(13).address
	const sdk = await createSession({
		pool,
		owner,
		keys: deriveKeys(owner, await derivationSignature(13)),
		artifacts: createArtifacts({ kind: "gateway", urls: [nowhere] }),
		publicClient: createPublicClient({ transport: http(nowhere, { retryCount: 0 }) }),
	})
	expect(sdk.noteManager.getNotes()).toEqual([])
})

const deployBlock = 5_000_000n

/** A chain whose history below the deploy block is pruned, as public Sepolia nodes serve it. */
function prunedChain(head = deployBlock + 100n) {
	const reads: { address?: string; fromBlock?: string; toBlock?: string }[] = []
	const transport = custom({
		request: async ({ method, params }) => {
			if (method === "eth_chainId") return toHex(pool.chainId)
			if (method === "eth_blockNumber") return toHex(head)
			if (method !== "eth_getLogs") throw new Error(`unexpected ${method}`)
			const [filter] = params as [{ address?: string; fromBlock?: string; toBlock?: string }]
			reads.push(filter)
			if (BigInt(filter.fromBlock ?? 0) < deployBlock) throw new Error("pruned history unavailable")
			return []
		},
	})
	return { reads, publicClient: createPublicClient({ transport }) }
}

async function sessionOn(publicClient: PublicClient) {
	const owner = anvilAccount(13).address
	const sdk = await createSession({
		pool: { ...pool, deployBlock },
		owner,
		keys: deriveKeys(owner, await derivationSignature(13)),
		artifacts: createArtifacts({ kind: "gateway", urls: [nowhere] }),
		publicClient,
	})
	return { owner, sdk }
}

it("starts note discovery at the pool's deploy block, never at genesis, reading at most one log window a request", async () => {
	const { reads, publicClient } = prunedChain(deployBlock + 2_499n)
	const { sdk } = await sessionOn(publicClient)
	// Its own floor as well as the RPC adapter's: the SDK's fallback never fires for a cursor at 0x0.
	expect(sdk.noteManager.getSyncCursor()).toBe(toHex(deployBlock))
	await sdk.session.discoverNotes()
	const vault = reads.filter((r) => r.address?.toLowerCase() === pool.poolVault)
	expect(vault[0]?.fromBlock).toBe(toHex(deployBlock))
	expect(vault.some((r) => r.toBlock === toHex(deployBlock + 2_499n))).toBe(true)
	const widest = reads.reduce(
		(w, r) => (r.toBlock?.startsWith("0x") && r.fromBlock ? Math.max(w, Number(BigInt(r.toBlock) - BigInt(r.fromBlock)) + 1) : w),
		0,
	)
	expect(widest).toBe(Number(L1_LOG_WINDOW))
})

/** An answer one byte past `@pp/l1-http`'s 10 MiB cap on a range's logs; never parsed. */
const OVER_CAP_BODY = Buffer.alloc(10 * 1024 * 1024 + 1)

type LogRead = { address: string; topics: string; from: bigint; to: bigint; overCap: boolean }

/** A node over HTTP that answers each log range as `answer` says, logs or an answer past l1-http's cap, recording each. */
async function logNode(head: bigint, answer: (read: LogRead) => object[] | "over-cap") {
	const reads: LogRead[] = []
	const server = createServer((req, res) => {
		let raw = ""
		req.on("data", (c) => {
			raw += c
		})
		req.on("end", () => {
			const { id, method, params } = JSON.parse(raw) as {
				id: number
				method: string
				params: [{ address: string; topics?: unknown; fromBlock: string; toBlock: string }]
			}
			const reply = (body: object) =>
				res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, ...body }))
			if (method === "eth_chainId") return reply({ result: toHex(pool.chainId) })
			if (method === "eth_blockNumber") return reply({ result: toHex(head) })
			if (method !== "eth_getLogs") return reply({ error: { code: -32601, message: method } })
			const [{ address, topics, fromBlock, toBlock }] = params
			const read = {
				address: address.toLowerCase(),
				topics: JSON.stringify(topics),
				from: BigInt(fromBlock),
				to: BigInt(toBlock),
				overCap: false,
			}
			reads.push(read)
			const logs = answer(read)
			read.overCap = logs === "over-cap"
			if (logs !== "over-cap") return reply({ result: logs })
			res.writeHead(200, { "content-type": "application/json" }).end(OVER_CAP_BODY)
		})
	})
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
	onTestFinished(() => new Promise<void>((r) => server.close(() => r())))
	return { reads, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
}

/** A node that answers any log range wider than `widest` blocks past l1-http's cap. */
const overCapNode = (head: bigint, widest: bigint) => logNode(head, (r) => (r.to - r.from + 1n > widest ? "over-cap" : []))

it("splits a log window answered over l1-http's cap, asking for each such range once", async () => {
	const node = await overCapNode(deployBlock + 999n, 500n)
	const { sdk } = await sessionOn(createPublicClient({ transport: l1Transport(node.url, servedHeads()) }))
	await sdk.session.discoverNotes()
	// One key per query: the SDK reads several events over the same window.
	const overCap = node.reads.filter((r) => r.overCap).map((r) => `${r.address} ${r.topics} ${r.from} ${r.to}`)
	expect(overCap.length).toBeGreaterThan(0)
	expect(new Set(overCap).size).toBe(overCap.length)
	const vault = node.reads.filter((r) => r.address === pool.poolVault)
	const queries = new Set(vault.map((r) => r.topics))
	expect(queries.size).toBeGreaterThan(0)
	for (const topics of queries) {
		const served = vault.filter((r) => r.topics === topics && !r.overCap).toSorted((a, b) => (a.from < b.from ? -1 : 1))
		expect(served[0]?.from, topics).toBe(deployBlock)
		expect(served.at(-1)?.to, topics).toBe(deployBlock + 999n)
		expect(
			served.every((r, i) => i === 0 || r.from === (served[i - 1]?.to ?? 0n) + 1n),
			topics,
		).toBe(true)
	}
}, 30_000)

const NOTE_TOPIC = toEventSelector("Note(bytes32,bytes)")

it("a full block's logs always fit: discovery splits each range around a block whose Note logs pass 10 MiB, then reads the block in one answer", async () => {
	const block = deployBlock + 7n
	const note = (i: number) => ({
		address: pool.poolVault,
		topics: [NOTE_TOPIC, toHex(i, { size: 32 })],
		data: encodeAbiParameters([{ type: "bytes" }], ["0x"]),
		blockNumber: toHex(block),
		transactionHash: toHex(1n, { size: 32 }),
		transactionIndex: "0x0",
		blockHash: toHex(2n, { size: 32 }),
		logIndex: toHex(i),
		removed: false,
	})
	const count = Math.ceil((10 * 1024 * 1024 + 64 * 1024) / JSON.stringify(note(0)).length)
	const notes = Array.from({ length: count }, (_, i) => note(i))
	const node = await logNode(deployBlock + 99n, (r) => (r.topics.includes(NOTE_TOPIC) && r.from <= block && block <= r.to ? notes : []))
	const { sdk } = await sessionOn(createPublicClient({ transport: l1Transport(node.url, servedHeads()) }))
	await expect(sdk.session.discoverNotes()).resolves.toEqual([])
	const holding = node.reads.filter((r) => r.topics.includes(NOTE_TOPIC) && r.from <= block && block <= r.to)
	expect(holding.length).toBeGreaterThan(1)
	expect(holding.slice(0, -1).every((r) => r.to > r.from)).toBe(true)
	expect(holding.map((r) => [r.from, r.to]).at(-1)).toEqual([block, block])
}, 60_000)

it("floors the SDK's rescan from block 0, taken when no ASP snapshot is served, at the deploy block", async () => {
	const { reads, publicClient } = prunedChain()
	const { owner, sdk } = await sessionOn(publicClient)
	const word = (n: bigint) => toHex(n, { size: 32 })
	sdk.noteManager.addNote({
		noteAddressHash: word(1n),
		commitment: word(2n),
		value: toHex(1n),
		tokenId: pool.asset,
		label: word(3n),
		status: NoteStatus.ACTIVE,
		ownerAddress: owner,
		noteSecret: word(4n),
		isOwned: true,
		createdAtBlock: toHex(deployBlock),
		spentAtBlock: null,
		txHash: word(5n),
	})
	// No ASP answers at `nowhere`, so the purge rescans the chain; the per-note check after it is not served.
	await sdk.session.purgePhantomNotes({ dryRun: true }).catch(() => undefined)
	expect(reads.length).toBeGreaterThan(0)
	expect(new Set(reads.map((r) => r.fromBlock))).toEqual(new Set([toHex(deployBlock)]))
})
