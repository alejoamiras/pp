import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { L1_LOG_WINDOW } from "@pp/l1-http"
import { createPublicClient, custom, type Hex, type PublicClient, toHex } from "viem"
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
const tick = () => new Promise((r) => setTimeout(r, 0))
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
 * Serves the head and waits until its finalized read has settled, seen as a kept answer to blocks 1 to 2. A pass
 * serves the same head, so its first window can be kept too: a request sent before that read settles keeps nothing.
 */
async function settleFinalized(client: PublicClient, kept: KeptLogs) {
	await client.getBlockNumber()
	await vi.waitFor(async () => {
		await client.getLogs({ fromBlock: 1n, toBlock: 2n })
		expect(kept.bytes).toBeGreaterThan(0)
	})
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
	const publicClient = createPublicClient({ transport: l1Transport(node.url, heads, timing, kept), ccipRead: false })
	const sdk = await createSession({
		pool: { ...pool, l1Rpc: node.url, aspApiUrl: node.url },
		owner,
		keys: deriveKeys(owner, await derivationSignature(13)),
		artifacts: createArtifacts({ kind: "gateway", urls: [nowhere] }),
		publicClient,
	})
	await settleFinalized(publicClient, kept)
	const start = node.reads.length
	const sync = discoverer(sdk, heads)
	await expect(sync()).rejects.toThrow()
	failed = true
	expect(sdk.noteManager.getSyncCursor()).toBe(toHex(deployBlock))
	const first = node.reads.length
	between(node.reads.slice(start))
	await sync()
	expect(sdk.noteManager.getSyncCursor()).toBe(toHex(head))
	return { pass1: node.reads.slice(start, first), pass2: node.reads.slice(first) }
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

it("keeps nothing more once at its cap, and the pass after reads only the windows past what it kept", async () => {
	const kept = new KeptLogs(1024)
	let answered: string[] = []
	let held: string[] = []
	const { pass2 } = await passAfterFailure("error", kept, {}, (pass1) => {
		answered = pass1.filter((r) => r.answered).map((r) => r.key)
		held = answered.filter((k) => kept.get(k) !== undefined)
		expect(answered).toHaveLength(10)
		expect(held).toEqual(answered.slice(0, held.length))
		expect(held.length).toBeGreaterThan(0)
		expect(held.length).toBeLessThan(10)
	})
	expect(kept.bytes).toBeLessThanOrEqual(1024)
	expect(pass2.filter((r) => answered.includes(r.key)).map((r) => r.key)).toEqual(answered.slice(held.length))
})

it("never keeps a truncated answer or one over l1-http's cap", async () => {
	const answers: Answer[] = ["truncated", "over-cap", []]
	const node = await chainNode((r) => (r.from === deployBlock ? (answers.shift() ?? []) : []))
	const kept = new KeptLogs()
	const client = createPublicClient({ transport: l1Transport(node.url, servedHeads(), { retryCount: 0 }, kept), ccipRead: false })
	await settleFinalized(client, kept)
	const range = { fromBlock: deployBlock, toBlock: deployBlock + 999n }
	await expect(client.getLogs(range)).rejects.toThrow()
	await expect(client.getLogs(range)).rejects.toThrow()
	await expect(client.getLogs(range)).resolves.toEqual([])
	await client.getLogs(range)
	expect(node.reads.filter((r) => r.from === deployBlock)).toHaveLength(3)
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
		reply = []
		await getLogs(filter)
		return asked.logs - before === 1
	}
	const range = (from: bigint, to: bigint) => ({ address: pool.poolVault, fromBlock: toHex(from), toBlock: toHex(to) })
	const log = (n: bigint, removed = false) => ({ blockNumber: toHex(n), logIndex: "0x0", removed })

	expect(await kept(range(0x10n, 0x20n), [])).toBe(false)
	await client.getBlockNumber()
	await tick()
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
	expect(await kept(range(0x80n, 0x70n), [])).toBe(false)
	const aborted = client.request(
		{ method: "eth_getLogs", params: [range(0x10n, 0x20n) as { fromBlock: Hex }] },
		{ signal: AbortSignal.abort(new Error("left")) },
	)
	await expect(aborted).rejects.toThrow("left")
	expect(asked.finalized).toBe(1)

	// An endpoint that refuses the finalized read has nothing kept until it serves a higher head and names one.
	const other = createPublicClient({ transport: keepingFinalLogs(inner, new KeptLogs()), cacheTime: 0, ccipRead: false })
	const otherKept = async (filter: object) => {
		const before = asked.logs
		await other.request({ method: "eth_getLogs", params: [filter as { fromBlock: Hex }] })
		await other.request({ method: "eth_getLogs", params: [filter as { fromBlock: Hex }] })
		return asked.logs - before === 1
	}
	final = new Error("finalized unsupported")
	await other.getBlockNumber()
	await tick()
	expect(await otherKept(range(0x90n, 0xa0n))).toBe(false)
	final = { number: toHex(at) }
	expect(await otherKept(range(0x90n, 0xa0n))).toBe(false)
	served = at + 1n
	await other.getBlockNumber()
	await tick()
	expect(await otherKept(range(0x90n, 0xa0n))).toBe(true)
	expect(asked.finalized).toBe(3)
})

it("keeps no answer to a request sent before the finalized read it would be checked against settled", async () => {
	let settle: (block: unknown) => void = () => undefined
	let logs = 0
	let reply: unknown = []
	const inner = custom(
		{
			request: async ({ method }) => {
				if (method === "eth_blockNumber") return toHex(0x1000n)
				if (method === "eth_getBlockByNumber") return new Promise((r) => (settle = r))
				logs++
				return reply
			},
		},
		{ retryCount: 0 },
	)
	const kept = new KeptLogs()
	const client = createPublicClient({ transport: keepingFinalLogs(inner, kept), cacheTime: 0, ccipRead: false })
	const getLogs = () => client.request({ method: "eth_getLogs", params: [{ fromBlock: "0x10", toBlock: "0x20" }] })
	await client.getBlockNumber()
	// Its answer may be of a fork L1 leaves before it names the range final, so a later read must not vouch for it, and
	// nothing of it waits on the read.
	reply = Array.from({ length: 1000 }, () => ({ blockNumber: "0x10", removed: false, data: `0x${"00".repeat(512)}` }))
	await getLogs()
	settle({ number: toHex(0xf00n) })
	await tick()
	expect(kept.bytes).toBe(0)
	reply = []
	await getLogs()
	await getLogs()
	expect(logs).toBe(2)
})

it("keeps nothing more once an answer would pass its cap, and never one past it by itself", () => {
	const kept = new KeptLogs(10)
	expect(kept.takes("a")).toBe(true)
	for (const key of ["a", "b", "c", "d"]) kept.keep(key, "[]")
	expect([kept.takes("a"), kept.takes("e")]).toEqual([false, false])
	kept.keep("b", "[1]")
	expect(["a", "b", "c", "d"].map((k) => kept.get(k))).toEqual(["[]", "[]", "[]", undefined])
	expect(kept.bytes).toBe(9)
	const small = new KeptLogs(2)
	small.keep("a", "[]")
	expect([small.get("a"), small.bytes]).toEqual([undefined, 0])
})
