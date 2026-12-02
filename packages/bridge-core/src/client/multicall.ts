import { type Address, encodeFunctionData, type Hex } from "viem"
import { PROCESSOR_PORTAL_ABI } from "../factory-abi"
import type { PreparedBridgeSpend } from "./types"

/** Multicall3's canonical address, the same on every chain it is deployed to. */
export const MULTICALL3: Address = "0xcA11bde05977b3631167028862bE2a173976CA11"

/**
 * keccak256 of Multicall3's runtime code: equal on Sepolia and Ethereum mainnet, and to solc 0.8.12
 * (10,000,000 optimizer runs, london, source key `Multicall3.sol`) building mds1/multicall at
 * ebd8b644. A forge build of that repository keys the source `src/Multicall3.sol` and differs in the
 * metadata hash alone. Any other code at the address turns batches off.
 */
export const MULTICALL3_CODEHASH: Hex = "0xd5c15df687b16f2ff992fc8d767b4216323184a2bbc6ee2f9c398c318e770891"

export const MULTICALL3_ABI = [
	{
		type: "function",
		name: "aggregate3",
		stateMutability: "payable",
		inputs: [
			{
				name: "calls",
				type: "tuple[]",
				components: [
					{ name: "target", type: "address" },
					{ name: "allowFailure", type: "bool" },
					{ name: "callData", type: "bytes" },
				],
			},
		],
		outputs: [
			{
				name: "returnData",
				type: "tuple[]",
				components: [
					{ name: "success", type: "bool" },
					{ name: "returnData", type: "bytes" },
				],
			},
		],
	},
] as const

export type BatchSpend = Pick<PreparedBridgeSpend, "proof" | "noteData" | "secretHash">

/** The portal's `bridgeFromPool` calldata for one spend, as today's direct call sends it. */
export const bridgeCalldata = (s: BatchSpend): Hex =>
	encodeFunctionData({ abi: PROCESSOR_PORTAL_ABI, functionName: "bridgeFromPool", args: [s.proof, s.noteData, s.secretHash] })

/** Most exit tickets one batched settle carries. */
export const MAX_SETTLES = 16

/**
 * One `aggregate3` call carrying each settle calldata to `portal`, in the order given, each allowed to
 * fail alone: a ticket another payer settled first must not revert the rest. The outer call then
 * succeeds whatever its inner calls did, so a ticket's outcome is read from the portal, never from it.
 */
export function settleBatchCall(portal: Address, calls: readonly Hex[]) {
	return {
		address: MULTICALL3,
		abi: MULTICALL3_ABI,
		functionName: "aggregate3" as const,
		args: [calls.map((callData) => ({ target: portal, allowFailure: true, callData }))] as const,
	}
}

/**
 * One `aggregate3` call carrying each spend to `portal`, in the order given, with no value. The send
 * passes `allowFailure: false`, so one revert reverts all; `true` is for `eth_call` diagnostics only,
 * since Multicall3 replaces an inner revert with "Multicall3: call failed".
 */
export function batchCall(portal: Address, spends: readonly BatchSpend[], allowFailure: boolean) {
	return {
		address: MULTICALL3,
		abi: MULTICALL3_ABI,
		functionName: "aggregate3" as const,
		args: [spends.map((s) => ({ target: portal, allowFailure, callData: bridgeCalldata(s) }))] as const,
	}
}
