import { PROCESSOR_PORTAL_ABI } from "@pp/bridge-core"
import { type BatchSpend, bridgeCalldata, MAX_SETTLES, MULTICALL3, MULTICALL3_ABI } from "@pp/bridge-core/batch"
import { type Address, encodeFunctionData, getAddress, type Hash, type Hex } from "viem"
import { describe, expect, test, vi } from "vitest"
import { demoSender } from "./demo-sender"

/** A stand-in pin: the real runtime is 3.8 KB that no browser-safe module exports, and only the comparison is under test. */
const PINNED = vi.hoisted(() => "0x6080604052348015600f57600080fd5b50" as const)
vi.mock("@pp/bridge-core/batch", async (actual) => {
	const { keccak256 } = await import("viem")
	return { ...(await actual<typeof import("@pp/bridge-core/batch")>()), MULTICALL3_CODEHASH: keccak256(PINNED) }
})

const ADDRESS = getAddress("0x00000000000000000000000000000000000000aa")
const PORTAL: Address = "0x00000000000000000000000000000000000000d4"
const TX: Hash = `0x${"ab".repeat(32)}`
const SPEND: BatchSpend = {
	proof: {
		pA: [1n, 2n],
		pB: [
			[3n, 4n],
			[5n, 6n],
		],
		pC: [7n, 8n],
		pubSignals: [[9n, 10n]],
	},
	noteData: [{ hint: `0x${"11".repeat(32)}`, data: "0x1234" }],
	secretHash: `0x${"22".repeat(32)}`,
}

/**
 * A node on 31337 whose portal has code and whose Multicall3 address holds `multicall`, failing the first
 * `failedReads` reads of it; it keeps what it was asked to send.
 */
function node(multicall: Hex, failedReads = 0) {
	const sent: unknown[] = []
	let failing = failedReads
	const doFetch = (async (_url: string, init: RequestInit) => {
		const { id, method, params } = JSON.parse(String(init.body)) as { id: number; method: string; params: [{ toString(): string }] }
		if (method === "eth_sendTransaction") sent.push(params[0])
		const atMulticall = String(params[0]).toLowerCase() === MULTICALL3.toLowerCase()
		if (method === "eth_getCode" && atMulticall && failing-- > 0)
			return new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message: "down" } }))
		const code = atMulticall ? multicall : "0x6001"
		const result = { eth_chainId: "0x7a69", eth_getCode: code, eth_sendTransaction: TX }[method] ?? "0x1"
		return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }))
	}) as unknown as typeof fetch
	const s = demoSender({ l1RpcUrl: "http://127.0.0.1:8545", chainId: 31337, portal: PORTAL, address: ADDRESS, fetch: doFetch })
	const send = (tx: Record<string, unknown>) =>
		s.provider.request({ method: "eth_sendTransaction", params: [{ from: ADDRESS, to: MULTICALL3, ...tx }] })
	return { s, sent, send }
}

type Call = { target: Address; allowFailure: boolean; callData: Hex }
const call = (over: Partial<Call> = {}): Call => ({ target: PORTAL, allowFailure: false, callData: bridgeCalldata(SPEND), ...over })
const aggregate = (calls: Call[]) => encodeFunctionData({ abi: MULTICALL3_ABI, functionName: "aggregate3", args: [calls] })

describe("the local demo's sender, for a batch", () => {
	test("sends aggregate3 of portal bridges that cannot fail alone, with no value, once Multicall3 holds its pinned code", async () => {
		const n = node(PINNED)
		await n.s.ready()
		await expect(n.send({ data: aggregate([call(), call()]), value: "0x0" })).resolves.toBe(TX)
		await expect(n.send({ data: aggregate([call()]) })).resolves.toBe(TX)
		expect(n.sent).toHaveLength(2)
	})

	test("reads Multicall3's code again at a batch when the read at the deployment check failed", async () => {
		const n = node(PINNED, 1)
		await n.s.ready()
		await expect(n.send({ data: aggregate([call()]) })).resolves.toBe(TX)
		expect(n.sent).toHaveLength(1)
	})

	test.each([
		["a call to another target", { data: aggregate([call(), call({ target: ADDRESS })]) }],
		["a call allowed to fail", { data: aggregate([call({ allowFailure: true })]) }],
		["a value", { data: aggregate([call()]), value: "0x1" }],
		["a call that is no bridge", { data: aggregate([call({ callData: "0x12345678" })]) }],
		["a bridge with bytes past its arguments", { data: aggregate([call({ callData: `${bridgeCalldata(SPEND)}00` })]) }],
		["bytes past the batch's own arguments", { data: `${aggregate([call()])}00` }],
		["a value that is no number", { data: aggregate([call()]), value: "0x" }],
		["more calls than one batch carries", { data: aggregate(Array(5).fill(call())) }],
		["calls in input beside data", { data: aggregate([call()]), input: aggregate([call({ target: ADDRESS })]) }],
	])("refuses %s, sending nothing", async (_name, tx) => {
		const n = node(PINNED)
		await n.s.ready()
		await expect(n.send(tx)).rejects.toMatchObject({ code: 4001 })
		expect(n.sent).toEqual([])
	})

	const COSIGN = { checkpointNumber: 3n, exitId: `0x${"55".repeat(32)}`, signature: `0x${"44".repeat(65)}` } as const
	// Encoded with the portal's own ABI, so the sender's copy of the settle signatures cannot drift unseen.
	const settle = (kind: "settleRagequit" | "settlePublicExit", payee: Address = ADDRESS) =>
		kind === "settleRagequit"
			? encodeFunctionData({
					abi: PROCESSOR_PORTAL_ABI,
					functionName: kind,
					args: [payee, 5n, 7n, 1n, 1n, 0n, [`0x${"33".repeat(32)}`], COSIGN],
				})
			: encodeFunctionData({
					abi: PROCESSOR_PORTAL_ABI,
					functionName: kind,
					args: [payee, 5n, 1n, 1n, 1n, [`0x${"33".repeat(32)}`], COSIGN],
				})
	const OTHER_PAYEE: Address = "0x000000000000000000000000000000000000dead"
	const settles = (calls: Call[]) => ({ data: aggregate(calls), gas: "0x1e8480" })
	const settleCall = (over: Partial<Call> = {}) => call({ allowFailure: true, callData: settle("settlePublicExit"), ...over })

	test("sends aggregate3 of portal settles allowed to fail alone, with no value and a gas limit of its own", async () => {
		const n = node(PINNED)
		await n.s.ready()
		await expect(n.send(settles([settleCall(), settleCall({ callData: settle("settleRagequit") })]))).resolves.toBe(TX)
		await expect(n.send(settles(Array(MAX_SETTLES).fill(settleCall())))).resolves.toBe(TX)
		expect(n.sent).toHaveLength(2)
	})

	test.each([
		["a settle to another target", settles([settleCall(), settleCall({ target: ADDRESS })])],
		["a call that is no settle", settles([settleCall(), settleCall({ callData: bridgeCalldata(SPEND) })])],
		["a value", { ...settles([settleCall()]), value: "0x1" }],
		["no gas limit of its own", { data: aggregate([settleCall()]) }],
		["a settle not allowed to fail", settles([settleCall({ allowFailure: false })])],
		["a settle with bytes past its arguments", settles([settleCall({ callData: `${settle("settlePublicExit")}00` })])],
		["more settles than one batch carries", settles(Array(MAX_SETTLES + 1).fill(settleCall()))],
		["settles of two payees", settles([settleCall(), settleCall({ callData: settle("settleRagequit", OTHER_PAYEE) })])],
		["a zero gas limit", { ...settles([settleCall()]), gas: "0x0" }],
		["no calls", settles([])],
	])("refuses a settle batch with %s, sending nothing", async (_name, tx) => {
		const n = node(PINNED)
		await n.s.ready()
		await expect(n.send(tx)).rejects.toMatchObject({ code: 4001 })
		expect(n.sent).toEqual([])
	})

	test("with other code at Multicall3 its check still passes and portal sends go out, but every batch is refused", async () => {
		const n = node("0x6001")
		await expect(n.s.ready()).resolves.toBeUndefined()
		await expect(n.send({ data: aggregate([call()]) })).rejects.toMatchObject({ code: 4001 })
		await expect(n.send({ to: PORTAL, data: bridgeCalldata(SPEND) })).resolves.toBe(TX)
		expect(n.sent).toHaveLength(1)
	})
})
