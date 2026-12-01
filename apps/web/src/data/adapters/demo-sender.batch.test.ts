import { type BatchSpend, bridgeCalldata, MULTICALL3, MULTICALL3_ABI } from "@pp/bridge-core/batch"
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

/** A node on 31337 whose portal has code and whose Multicall3 address holds `multicall`; it keeps what it was asked to send. */
function node(multicall: Hex) {
	const sent: unknown[] = []
	const doFetch = (async (_url: string, init: RequestInit) => {
		const { id, method, params } = JSON.parse(String(init.body)) as { id: number; method: string; params: [{ toString(): string }] }
		if (method === "eth_sendTransaction") sent.push(params[0])
		const code = String(params[0]).toLowerCase() === MULTICALL3.toLowerCase() ? multicall : "0x6001"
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

	test("with other code at Multicall3 its check still passes and portal sends go out, but every batch is refused", async () => {
		const n = node("0x6001")
		await expect(n.s.ready()).resolves.toBeUndefined()
		await expect(n.send({ data: aggregate([call()]) })).rejects.toMatchObject({ code: 4001 })
		await expect(n.send({ to: PORTAL, data: bridgeCalldata(SPEND) })).resolves.toBe(TX)
		expect(n.sent).toHaveLength(1)
	})
})
