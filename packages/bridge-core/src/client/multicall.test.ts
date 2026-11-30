import { POOL_VAULT_ERRORS_ABI } from "@pp/pool-client"
import { decodeFunctionData, encodeErrorResult, type Hex, keccak256, size, toHex } from "viem"
import { describe, expect, it } from "vitest"
import { MULTICALL3_RUNTIME } from "../../scripts/sandbox/multicall3"
import { PROCESSOR_PORTAL_ABI } from "../factory-abi"
import { PORTAL } from "../test/client-fakes"
import { decodeReturnError } from "./boundary"
import { type BatchSpend, batchCall, MULTICALL3, MULTICALL3_ABI, MULTICALL3_CODEHASH } from "./multicall"

const spend = (n: bigint): BatchSpend => ({
	proof: {
		pA: [n, n + 1n],
		pB: [
			[n, n],
			[n, n],
		],
		pC: [n, n],
		pubSignals: [[n, n + 2n]],
	},
	noteData: [{ hint: toHex(n, { size: 32 }), data: toHex(n, { size: 2 }) }],
	secretHash: toHex(n + 7n, { size: 32 }),
})

it("pins the hash of the runtime the local stack installs", () => {
	expect(keccak256(MULTICALL3_RUNTIME)).toBe(MULTICALL3_CODEHASH)
	expect(size(MULTICALL3_RUNTIME)).toBe(3808)
})

describe("batchCall", () => {
	it.each([false, true])("carries each spend to the portal in pick order, allowFailure %s, no value", (allowFailure) => {
		const spends = [spend(3n), spend(1n), spend(2n)]
		const call = batchCall(PORTAL, spends, allowFailure)
		expect(call).toMatchObject({ address: MULTICALL3, functionName: "aggregate3" })
		expect(call).not.toHaveProperty("value")
		const [calls] = call.args
		expect(calls.map((c) => [c.target, c.allowFailure])).toEqual(spends.map(() => [PORTAL, allowFailure]))
		const decoded = calls.map((c) => decodeFunctionData({ abi: PROCESSOR_PORTAL_ABI, data: c.callData }))
		expect(decoded.map((d) => d.functionName)).toEqual(["bridgeFromPool", "bridgeFromPool", "bridgeFromPool"])
		expect(decoded.map((d) => d.args)).toEqual(spends.map((s) => [s.proof, s.noteData, s.secretHash]))
		expect(MULTICALL3_ABI[0].name).toBe("aggregate3")
	})
})

const SOLIDITY_ERROR = [{ type: "error", name: "Error", inputs: [{ name: "message", type: "string" }] }] as const

describe("decodeReturnError", () => {
	const pool = (errorName: (typeof POOL_VAULT_ERRORS_ABI)[number]["name"]) => encodeErrorResult({ abi: POOL_VAULT_ERRORS_ABI, errorName })

	it.each([
		["a stale state root", pool("PoolVault_UnknownStateRoot"), { stale: "STATE_ROOT_STALE", revert: "PoolVault_UnknownStateRoot" }],
		["a stale ASP root", pool("PoolVault_InvalidASPRoot"), { stale: "ASP_ROOT_STALE", revert: "PoolVault_InvalidASPRoot" }],
		["a spent nullifier", pool("PoolVault_NullifierAlreadySpent"), { stale: null, revert: "PoolVault_NullifierAlreadySpent" }],
		[
			"a portal error",
			encodeErrorResult({ abi: PROCESSOR_PORTAL_ABI, errorName: "EntriesPaused" }),
			{ stale: null, revert: "EntriesPaused" },
		],
		[
			"a revert string, which names no error of ours",
			encodeErrorResult({ abi: SOLIDITY_ERROR, errorName: "Error", args: ["Multicall3: call failed"] }),
			{ stale: null },
		],
		["empty data", "0x" as Hex, { stale: null }],
		["an unknown selector", "0xdeadbeef" as Hex, { stale: null }],
	] as const)("names %s", (_, data, expected) => {
		expect(decodeReturnError(data)).toEqual(expected)
	})
})
