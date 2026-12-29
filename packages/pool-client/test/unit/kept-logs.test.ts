import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { L1_LOG_WINDOW } from "@pp/l1-http"
import { createPublicClient, custom, type Hex, toHex } from "viem"
import { expect, it, onTestFinished, vi } from "vitest"
import { discoverer, servedHeads } from "../../src/discovery.ts"
import { KeptLogs, keepingFinalLogs } from "../../src/kept-logs.ts"
import { deriveKeys } from "../../src/keys.ts"
import { type L1Timing, l1Transport } from "../../src/l1-transport.ts"
import { createArtifacts } from "../../src/runtime/artifacts.ts"
import { createSession } from "../../src/session.ts"
import type { PoolConfig } from "../../src/types.ts"
import { anvilAccount, derivationSignature } from "../support/users.ts"

const nowhere = "http://127.0.0.1:9"
const deployBlock = 5_000_000n
const head = deployBlock + 20n * L1_LOG_WINDOW - 1n
const finalized = head - 64n
const middle = deployBlock + 10n * L1_LOG_WINDOW
const pool: PoolConfig = {
	chainId: 31337,
	l1Rpc: nowhere,
	poolVault: "0x0000000000000000000000000000000000000001",
	entrypoint: "0x0000000000000000000000000000000000000002",
	aspRegistry: "0x0000000000000000000000000000000000000003",
	keystore: "0x0000000000000000000000000000000000000004",
	asset: "0x0000000000000000000000000000000000000005",
	deployBlock,
	aspApiUrl: nowhere,
}

type Read = { key: string; from: bigint; answered: boolean }
type Answer = object[] | "429" | "error" | "over-cap" | "truncated"

/** What a log read answered `answer` other than with a log list gets: its status and body. */
function fault(answer: Exclude<Answer, object[]>, id: number): [number, string | Buffer] {
	if (answer === "429") return [429, '{"error":"rate limited"}']
	if (answer === "error") return [200, JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "backend unavailable" } })]
	if (answer === "over-cap") return [200, Buffer.alloc(10 * 1024 * 1024 + 1)]
	return [200, `{"jsonrpc":"2.0","id":${id},"result":[`]
}

/** The chain's answer to every read but a log read. */
function chainAnswer(method: string, params: unknown[]): object {
	if (method === "eth_chainId") return { result: toHex(pool.chainId) }
	if (method === "eth_blockNumber") return { result: toHex(head) }
	if (method === "eth_getBlockByNumber" && params[0] === "finalized")
		return { result: { number: toHex(finalized), hash: `0x${"ab".repeat(32)}`, timestamp: "0x1", transactions: [] } }
	return { error: { code: -32601, message: method } }
}

/**
 * A node over HTTP whose chain holds no pool event, answering each log read as `logs` says and recording it; its ASP
 * answers every request 501, as the Sepolia front answers note events.
 */
async function chainNode(logs: (read: Read) => Answer = () => []) {
	const reads: Read[] = []
	const server = createServer((req, res) => {
		let raw = ""
		req.on("data", (c) => {
			raw += c
		})
		req.on("end", () => {
			if (req.method !== "POST") return res.writeHead(501).end()
			const { id, method, params } = JSON.parse(raw) as { id: number; method: string; params: unknown[] }
			const send = (status: number, body: string | Buffer) => res.writeHead(status, { "content-type": "application/json" }).end(body)
			if (method !== "eth_getLogs") return send(200, JSON.stringify({ jsonrpc: "2.0", id, ...chainAnswer(method, params) }))
			const read = { key: JSON.stringify(params), from: BigInt((params[0] as { fromBlock: string }).fromBlock), answered: true }
			reads.push(read)
			const answer = logs(read)
			read.answered = Array.isArray(answer)
			return Array.isArray(answer) ? send(200, JSON.stringify({ jsonrpc: "2.0", id, result: answer })) : send(...fault(answer, id))
		})
	})
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
	onTestFinished(() => new Promise<void>((r) => server.close(() => r())))
	return { reads, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
}

/**
 * Two discovery passes of one session: the first meets `fault` on every log read from its first read of the middle
 * window until the pass has failed, the second meets none; `between` sees the first pass's log reads.
 */
async function passAfterFailure(fault: "429" | "error", kept: KeptLogs, timing: L1Timing = {}, between = (_: Read[]) => {}) {
	let faulting = false
	let failed = false
	const node = await chainNode((r) => {
		if (r.from === middle) faulting = true
		return faulting && !failed ? fault : []
	})
	const heads = servedHeads()
	const owner = anvilAccount(13).address
	const sdk = await createSession({
		pool: { ...pool, l1Rpc: node.url, aspApiUrl: node.url },
		owner,
		keys: deriveKeys(owner, await derivationSignature(13)),
		artifacts: createArtifacts({ kind: "gateway", urls: [nowhere] }),
		publicClient: createPublicClient({ transport: l1Transport(node.url, heads, timing, kept), ccipRead: false }),
	})
	const sync = discoverer(sdk, heads)
	await expect(sync()).rejects.toThrow()
	failed = true
	expect(sdk.noteManager.getSyncCursor()).toBe(toHex(deployBlock))
	const first = node.reads.length
	between(node.reads.slice())
	await sync()
	expect(sdk.noteManager.getSyncCursor()).toBe(toHex(head))
	return { pass1: node.reads.slice(0, first), pass2: node.reads.slice(first) }
}

it("keeps the finalized windows a pass read before a refusal outlasted its reads, and the pass after reads none of them again", {
	timeout: 30_000,
}, async () => {
	// A 100 ms budget for l1-http's own 429 waits stands in for its 15 s one, and no retry by viem for its three, so the
	// SDK's own three retries give up within 7 s.
	const { pass1, pass2 } = await passAfterFailure("429", new KeptLogs(), { rateLimitBudgetMs: 100, retryCount: 0 })
	const answered = new Set(pass1.filter((r) => r.answered).map((r) => r.key))
	expect(answered.size).toBe(10)
	expect(pass2.filter((r) => answered.has(r.key))).toEqual([])
	expect(pass2.filter((r) => r.from === middle).length).toBeGreaterThan(0)
})

it("lets the oldest kept answers go at its cap, and the pass after reads those again and finishes", async () => {
	const kept = new KeptLogs(1024)
	let answered: string[] = []
	const { pass2 } = await passAfterFailure("error", kept, {}, (pass1) => {
		answered = pass1.filter((r) => r.answered).map((r) => r.key)
		expect(answered).toHaveLength(10)
		expect(kept.get(answered[0] ?? "")).toBeUndefined()
		expect(kept.get(answered[9] ?? "")).toBe("[]")
	})
	expect(kept.bytes).toBeGreaterThan(0)
	expect(kept.bytes).toBeLessThanOrEqual(1024)
	expect(pass2.some((r) => r.key === answered[0])).toBe(true)
})

it("never keeps a truncated answer or one over l1-http's cap", async () => {
	const answers: Answer[] = [[], "truncated", "over-cap", []]
	const node = await chainNode(() => answers.shift() ?? [])
	const kept = new KeptLogs()
	const client = createPublicClient({ transport: l1Transport(node.url, servedHeads(), { retryCount: 0 }, kept), ccipRead: false })
	await client.getBlockNumber()
	// Once one answer is kept the finalized read has settled, so each later keep is done a macrotask after its answer.
	await client.getLogs({ fromBlock: deployBlock + 1000n, toBlock: deployBlock + 1999n })
	await vi.waitFor(() => expect(kept.bytes).toBeGreaterThan(0))
	const range = { fromBlock: deployBlock, toBlock: deployBlock + 999n }
	for (const fails of [true, true, false]) {
		const read = client.getLogs(range)
		await (fails ? expect(read).rejects.toThrow() : expect(read).resolves.toEqual([]))
		await new Promise((r) => setTimeout(r, 0))
	}
	await client.getLogs(range)
	expect(node.reads).toHaveLength(4)
})

it("keeps only a log list inside a hex range ending at or below a finalized block the endpoint named, once it served a head", async () => {
	const at = 0x1000n
	let final: unknown = { number: toHex(at - 0x100n) }
	let served = at
	let reply: unknown = []
	const asked = { logs: 0, finalized: 0 }
	const inner = custom(
		{
			request: async ({ method }) => {
				if (method === "eth_blockNumber") return toHex(served)
				if (method === "eth_getBlockByNumber") {
					asked.finalized++
					if (final instanceof Error) throw final
					return final
				}
				asked.logs++
				if (reply instanceof Error) throw reply
				return reply
			},
		},
		{ retryCount: 0 },
	)
	const client = createPublicClient({ transport: keepingFinalLogs(inner, new KeptLogs()), cacheTime: 0, ccipRead: false })
	const getLogs = (filter: object) => client.request({ method: "eth_getLogs", params: [filter as { fromBlock: Hex }] })
	const kept = async (filter: object, answer: unknown) => {
		const before = asked.logs
		reply = answer
		await getLogs(filter).catch(() => undefined)
		await new Promise((r) => setTimeout(r, 0))
		reply = []
		await getLogs(filter)
		return asked.logs - before === 1
	}
	const range = (from: bigint, to: bigint) => ({ address: pool.poolVault, fromBlock: toHex(from), toBlock: toHex(to) })
	const log = (n: bigint, removed = false) => ({ blockNumber: toHex(n), logIndex: "0x0", removed })

	expect(await kept(range(0x10n, 0x20n), [])).toBe(false)
	await client.getBlockNumber()
	const inside = [log(0x10n), log(0x20n)]
	expect(await kept(range(0x10n, 0x20n), inside)).toBe(true)
	const hit = (await getLogs(range(0x10n, 0x20n))) as object[]
	hit.pop()
	expect(await getLogs(range(0x10n, 0x20n))).toEqual(inside)
	expect(await kept(range(0x30n, at - 0x100n), [])).toBe(true)
	expect(await kept(range(0x40n, at - 0xffn), [])).toBe(false)
	expect(await kept({ ...range(0x50n, 0x60n), toBlock: "finalized" }, [])).toBe(false)
	expect(await kept({ address: pool.poolVault, blockHash: `0x${"cd".repeat(32)}` }, [])).toBe(false)
	expect(await kept(range(0x70n, 0x80n), [log(0x81n)])).toBe(false)
	expect(await kept(range(0x70n, 0x80n), [log(0x70n, true)])).toBe(false)
	expect(await kept(range(0x70n, 0x80n), [{ blockNumber: null, removed: false }])).toBe(false)
	expect(await kept(range(0x70n, 0x80n), new Error("backend unavailable"))).toBe(false)
	expect(asked.finalized).toBe(1)

	// An endpoint that refuses the finalized read has nothing kept until it serves a higher head and names one.
	const other = createPublicClient({ transport: keepingFinalLogs(inner, new KeptLogs()), cacheTime: 0, ccipRead: false })
	const otherKept = async (filter: object) => {
		const before = asked.logs
		await other.request({ method: "eth_getLogs", params: [filter as { fromBlock: Hex }] })
		await new Promise((r) => setTimeout(r, 0))
		await other.request({ method: "eth_getLogs", params: [filter as { fromBlock: Hex }] })
		return asked.logs - before === 1
	}
	final = new Error("finalized unsupported")
	await other.getBlockNumber()
	expect(await otherKept(range(0x90n, 0xa0n))).toBe(false)
	final = { number: toHex(at) }
	expect(await otherKept(range(0x90n, 0xa0n))).toBe(false)
	served = at + 1n
	await other.getBlockNumber()
	expect(await otherKept(range(0x90n, 0xa0n))).toBe(true)
	expect(asked.finalized).toBe(3)
})

it("holds at most its cap, letting the oldest answers go, and keeps no answer over the cap by itself", () => {
	const kept = new KeptLogs(10)
	kept.keep("a", "[]")
	kept.keep("b", "[]")
	kept.keep("c", "[]")
	expect(kept.bytes).toBe(9)
	kept.keep("d", "[]")
	expect([kept.get("a"), kept.get("b"), kept.get("d")]).toEqual([undefined, "[]", "[]"])
	expect(kept.bytes).toBe(9)
	kept.keep("b", "[1]")
	expect(kept.get("b")).toBe("[]")
	kept.keep("e", "[0,0,0,0,0,0,0,0,0]")
	expect(kept.get("e")).toBeUndefined()
	expect(kept.bytes).toBe(9)
})
