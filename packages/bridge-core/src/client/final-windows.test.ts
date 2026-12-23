import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { bridgeMessageKey } from "@pp/bridge-spec/aztec"
import { encodeAbiParameters, encodeEventTopics, getAbiItem, type Hash, type Hex, toHex } from "viem"
import { expect, it, onTestFinished } from "vitest"
import { PROCESSOR_PORTAL_ABI } from "../factory-abi"
import { l1Reader } from "./bridge-client"
import { FinalWindows } from "./final-windows"
import { type ResolverDeployment, resolveNullifier, windowedLogs } from "./resolve"
import { LOCAL_TIMING } from "./timing"

const D: ResolverDeployment = {
	portal: "0x00000000000000000000000000000000000000a1",
	chainId: 31337,
	hub: toHex(0x0b5n, { size: 32 }),
	rollupVersion: 1n,
	asset: "0x00000000000000000000000000000000000000c3",
	poolVault: "0x00000000000000000000000000000000000000d4",
	deployBlock: 100n,
}
const BRIDGED = getAbiItem({ abi: PROCESSOR_PORTAL_ABI, name: "BridgedFromPool" })
const TX = `0x${"c0".repeat(32)}` as Hash
/** A block before the first pass's head: every pass's scan then reads eight 1,000-block windows from the deploy block. */
const HEAD = D.deployBlock + 7_499n

/** A bridge of `nullifier` at `block`, as an endpoint answers it, paying `amount` to `secretHash`'s claim. */
async function bridgeLog(nullifier: bigint, block: bigint, secretHash: bigint, amount: bigint) {
	const e = { nullifier, changeCommitment: 22n, amount, leafIndex: 5n }
	const messageKey = await bridgeMessageKey(D, e, secretHash)
	return {
		address: D.portal,
		blockHash: toHex(block, { size: 32 }),
		blockNumber: toHex(block),
		data: encodeAbiParameters(
			[{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }],
			[e.leafIndex, e.changeCommitment, amount],
		),
		logIndex: "0x0",
		removed: false,
		topics: encodeEventTopics({ abi: [BRIDGED], args: { messageKey, nullifier } }) as Hex[],
		transactionHash: TX,
		transactionIndex: "0x0",
	}
}

type RawLog = Awaited<ReturnType<typeof bridgeLog>>
type Chain = { head: bigint; finalized: "refused" | bigint; logs: RawLog[]; spent: boolean; down?: boolean }

/** A loopback endpoint serving `chain` as it stands at each request, recording every method it is asked. */
async function endpoint(chain: Chain) {
	const seen: string[] = []
	const answer = (method: string, params: unknown[]): unknown => {
		if (method === "eth_blockNumber") return toHex(chain.head)
		if (method === "eth_getBlockByNumber") {
			if (params[0] !== "finalized" || chain.finalized === "refused") return { error: { code: -32602, message: "invalid block tag" } }
			return { result: { number: toHex(chain.finalized), hash: toHex(chain.finalized, { size: 32 }) } }
		}
		if (method === "eth_call") return encodeAbiParameters([{ type: "uint256" }], [chain.spent ? 1n : 0n])
		const q = params[0] as { fromBlock: Hex; toBlock: Hex; topics: (Hex | Hex[] | null)[] }
		const wanted = [q.topics[2]].flat()
		return chain.logs.filter(
			(l) =>
				BigInt(l.blockNumber) >= BigInt(q.fromBlock) &&
				BigInt(l.blockNumber) <= BigInt(q.toBlock) &&
				wanted.includes(l.topics[2] as Hex),
		)
	}
	const server = createServer((req, res) => {
		let body = ""
		req.on("data", (chunk) => {
			body += chunk
		})
		req.on("end", () => {
			const { id, method, params } = JSON.parse(body) as { id: number; method: string; params: unknown[] }
			seen.push(method)
			if (method === "eth_getLogs" && chain.down) return void res.writeHead(503, { "content-type": "text/plain" }).end("down")
			const a = answer(method, params)
			const reply = method === "eth_getBlockByNumber" ? (a as object) : { result: a }
			res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, ...reply }))
		})
	})
	await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok))
	onTestFinished(() => new Promise<void>((ok) => server.close(() => ok())))
	const reader = l1Reader(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, LOCAL_TIMING)
	/** One pass a block later: `read`, and what it asked of the endpoint. */
	const pass = async <T>(read: () => Promise<T>) => {
		chain.head += 1n
		if (chain.finalized !== "refused") chain.finalized = chain.head - 64n
		seen.length = 0
		const value = await read()
		return {
			value,
			logs: seen.filter((m) => m === "eth_getLogs").length,
			finalized: seen.filter((m) => m === "eth_getBlockByNumber").length,
		}
	}
	return { reader, pass }
}

const OPEN = { nullifier: 11n, amount: 70n, secretHash: 99n }
const BRIDGED_AT = 1_250n

/** Three passes of a page's record reads over one open and one bridged record, with or without `windows`. */
async function threePasses(windows?: FinalWindows) {
	const bridged = { nullifier: 12n, amount: 70n, secretHash: 98n }
	const chain: Chain = { head: HEAD, finalized: 0n, logs: [await bridgeLog(12n, BRIDGED_AT, 98n, 70n)], spent: false }
	const { reader, pass } = await endpoint(chain)
	const passes = []
	for (let i = 0; i < 3; i++) {
		const open = await pass(() => resolveNullifier(reader, D, OPEN, false, 0n, windows))
		chain.head -= 1n
		const found = await pass(() => resolveNullifier(reader, D, bridged, false, 0n, windows))
		expect([open.value.kind, found.value.kind]).toEqual(["open", "bridged"])
		passes.push({ open: open.logs, bridged: found.logs, finalized: open.finalized + found.finalized })
	}
	return passes
}

it("reads a record's portal windows once each, above what L1 has finalized, and every window on every pass without", async () => {
	expect(await threePasses()).toEqual([
		{ open: 8, bridged: 2, finalized: 0 },
		{ open: 8, bridged: 2, finalized: 0 },
		{ open: 8, bridged: 2, finalized: 0 },
	])
	// The window holding the finalized block is read again each pass; a final event's window, never.
	expect(await threePasses(new FinalWindows())).toEqual([
		{ open: 8, bridged: 2, finalized: 1 },
		{ open: 1, bridged: 0, finalized: 1 },
		{ open: 1, bridged: 0, finalized: 1 },
	])
})

it("scans every window as without memory when the endpoint refuses to name a finalized block, asking once per head", async () => {
	const chain: Chain = { head: HEAD, finalized: "refused", logs: [], spent: false }
	const { reader, pass } = await endpoint(chain)
	const windows = new FinalWindows()
	const both = () => Promise.all([OPEN, { ...OPEN, nullifier: 14n }].map((i) => resolveNullifier(reader, D, i, false, 0n, windows)))
	for (let i = 0; i < 2; i++) expect(await pass(both)).toEqual({ value: [{ kind: "open" }, { kind: "open" }], logs: 16, finalized: 1 })
})

it("reads a record live, as without memory, from the pass its kept windows are contradicted on", async () => {
	const chain: Chain = { head: HEAD, finalized: 0n, logs: [], spent: false }
	const { reader, pass } = await endpoint(chain)
	const windows = new FinalWindows()
	expect((await pass(() => resolveNullifier(reader, D, OPEN, false, 0n, windows))).value).toEqual({ kind: "open" })
	// The bridge was in a final window the endpoint answered short, as one load-balanced backend can.
	chain.logs.push(await bridgeLog(OPEN.nullifier, BRIDGED_AT, OPEN.secretHash, OPEN.amount))
	chain.spent = true
	const healed = await pass(() => resolveNullifier(reader, D, OPEN, false, 0n, windows))
	expect(healed).toMatchObject({ value: { kind: "bridged", receipt: { l1TxHash: TX } }, logs: 1 + 2, finalized: 1 })
	expect(await pass(() => resolveNullifier(reader, D, OPEN, false, 0n, windows))).toMatchObject({ logs: 2, finalized: 0 })
})

it("keeps a record's memory through a failed read", async () => {
	const chain: Chain = { head: HEAD, finalized: 0n, logs: [], spent: false }
	const { reader, pass } = await endpoint(chain)
	const windows = new FinalWindows()
	await pass(() => resolveNullifier(reader, D, OPEN, false, 0n, windows))
	chain.down = true
	await expect(pass(() => resolveNullifier(reader, D, OPEN, false, 0n, windows))).rejects.toMatchObject({ status: 503 })
	chain.down = false
	expect(await pass(() => resolveNullifier(reader, D, OPEN, false, 0n, windows))).toMatchObject({ value: { kind: "open" }, logs: 1 })
}, 10_000)

it("never keeps a window that answered a log outside it, nor any window after it", async () => {
	let asked = 0
	const query = async (lo: bigint) => {
		asked++
		return lo === D.deployBlock ? [{ removed: false, blockNumber: 7_500n }] : []
	}
	const memory = { windows: new FinalWindows(), key: "k", finalized: 5_000n }
	await windowedLogs(D.deployBlock, 3_000n, false, query, memory)
	asked = 0
	await windowedLogs(D.deployBlock, 3_000n, false, query, memory)
	expect(asked).toBe(3)
})

it("keeps only windows at or below the finalized block, and answers a scan bounded below them from memory, cut at its bound", async () => {
	const logs = [
		{ removed: false, blockNumber: 150n },
		{ removed: false, blockNumber: 1_150n },
	]
	let asked = 0
	const query = async (lo: bigint, hi: bigint) => {
		asked++
		return logs.filter((l) => l.blockNumber >= lo && l.blockNumber <= hi)
	}
	const memory = { windows: new FinalWindows(), key: "k", finalized: 2_500n }
	const scan = async (head: bigint) => {
		asked = 0
		return { found: await windowedLogs(D.deployBlock, head, false, query, memory), asked }
	}
	expect(await scan(3_200n)).toEqual({ found: logs, asked: 4 })
	// The whole window 2,100–3,099 ends past the finalized block, so it is read again, with the partial one above it.
	expect(await scan(3_200n)).toEqual({ found: logs, asked: 2 })
	expect(await scan(1_000n)).toEqual({ found: [logs[0]], asked: 0 })
})
