import { afterAll, describe, expect, it } from "bun:test"
import { createPublicClient, createWalletClient, custom, toHex } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { FeeCapError, l1ChainFees, l1FeesPerGas, MIN_TIP_WEI, OPS_FEE_CAP_WEI, outbid } from "./l1-fees.ts"
import { stub } from "./send-path.fixtures.ts"
import { sepolia } from "./sepolia/chain.ts"
import { sepoliaWallet } from "./sepolia/wallet.ts"

const ACCOUNT = privateKeyToAccount(`0x${"11".repeat(32)}`)

/**
 * A Sepolia endpoint as ours answered on 5 December: a 2-wei suggested tip, whatever the blocks pay.
 * `tips` are the blocks' 25th-percentile tips, `base` the next block's base fee.
 */
function answersOf(o: { base: bigint; tips: bigint[] }): Record<string, unknown> {
	return {
		eth_chainId: toHex(11155111),
		eth_maxPriorityFeePerGas: "0x2",
		eth_getBlockByNumber: {
			number: "0x10",
			hash: `0x${"1".repeat(64)}`,
			timestamp: "0x1",
			baseFeePerGas: toHex(o.base),
			transactions: [],
		},
		eth_getTransactionCount: "0x0",
		eth_estimateGas: "0x5208",
		eth_feeHistory: {
			oldestBlock: "0x1",
			baseFeePerGas: [...o.tips.map(() => toHex(o.base)), toHex(o.base)],
			gasUsedRatio: o.tips.map(() => 1),
			reward: o.tips.map((t) => [toHex(t)]),
		},
	}
}

function endpoint(o: { base: bigint; tips: bigint[] }) {
	const answers = answersOf(o)
	return custom({
		request: async ({ method }: { method: string }) => {
			if (method in answers) return answers[method]
			// Not found, which viem neither retries nor fills from, as through the send path.
			throw Object.assign(new Error(`unserved: ${method}`), { code: -32601 })
		},
	})
}

const prepared = (transport: ReturnType<typeof endpoint>, fees?: ReturnType<typeof l1ChainFees>) =>
	createWalletClient({ account: ACCOUNT, chain: { ...sepolia, fees }, transport }).prepareTransactionRequest({
		to: ACCOUNT.address,
		value: 1n,
	})

describe("an L1 send's fees", () => {
	it("never take the endpoint's 2-wei tip while recent blocks pay 10,000 wei, or the percentile when it pays more", async () => {
		const spike = endpoint({ base: 88_000n, tips: Array(20).fill(10_000n) })
		// viem's own estimate, which stranded three sends on 5 December: the endpoint's tip under 1.2 times the base fee.
		expect(await prepared(spike)).toMatchObject({ maxPriorityFeePerGas: 2n, maxFeePerGas: 105_602n })
		expect(await prepared(spike, l1ChainFees(OPS_FEE_CAP_WEI))).toMatchObject({
			maxPriorityFeePerGas: MIN_TIP_WEI,
			maxFeePerGas: 2n * 88_000n + MIN_TIP_WEI,
		})
		// The median of the blocks' tips, above the floor; empty and outlying blocks move it no further.
		const busy = endpoint({ base: 88_000n, tips: [0n, 0n, ...Array(17).fill(5_000_000n), 900_000_000n] })
		expect(await l1FeesPerGas(createPublicClient({ transport: busy }), OPS_FEE_CAP_WEI)).toEqual({
			maxPriorityFeePerGas: 5_000_000n,
			maxFeePerGas: 176_000n + 5_000_000n,
		})
		// A public client's estimate on such a chain is the same, as a caller pricing its own send reads it.
		const reader = createPublicClient({ chain: { ...sepolia, fees: l1ChainFees(OPS_FEE_CAP_WEI) }, transport: spike })
		expect(await reader.estimateFeesPerGas()).toEqual({ maxPriorityFeePerGas: MIN_TIP_WEI, maxFeePerGas: 1_176_000n })
	})

	it("hold to the caller's cap, and refuse before signing when the next base fee reaches it", async () => {
		const cap = 1_000_000_000n
		const near = endpoint({ base: 900_000_000n, tips: Array(20).fill(300_000_000n) })
		expect(await prepared(near, l1ChainFees(cap))).toMatchObject({ maxFeePerGas: cap, maxPriorityFeePerGas: 300_000_000n })
		const at = endpoint({ base: cap, tips: [] })
		expect(await prepared(at, l1ChainFees(cap)).catch((e: Error) => [e.name, e.message])).toEqual([
			"FeeCapError",
			`the next block's base fee is ${cap} wei, at or above this send's cap of ${cap} wei`,
		])
		// The pause's own cap admits what the operational one refuses.
		expect(await prepared(at, l1ChainFees(9n * cap))).toMatchObject({ maxFeePerGas: 2n * cap + MIN_TIP_WEI })
	})

	it("replace a pending send strictly above it in both fields, at the fresh estimate when that is higher, never past the cap", () => {
		const pending = { maxFeePerGas: 7_895n, maxPriorityFeePerGas: 2n }
		expect(outbid(pending, { maxFeePerGas: 5_000n, maxPriorityFeePerGas: 1n }, 10n ** 9n)).toEqual({
			maxFeePerGas: 9_869n,
			maxPriorityFeePerGas: 3n,
		})
		expect(outbid(pending, { maxFeePerGas: 1_176_000n, maxPriorityFeePerGas: MIN_TIP_WEI }, 10n ** 9n)).toEqual({
			maxFeePerGas: 1_176_000n,
			maxPriorityFeePerGas: MIN_TIP_WEI,
		})
		expect(outbid(pending, { maxFeePerGas: 2n * 10n ** 9n, maxPriorityFeePerGas: MIN_TIP_WEI }, 10n ** 9n).maxFeePerGas).toBe(10n ** 9n)
		expect(() => outbid({ maxFeePerGas: 900n, maxPriorityFeePerGas: 1n }, pending, 1_000n)).toThrow(FeeCapError)
	})

	it("price every send of the wallet pp-env builds for Sepolia, the seed's approval and deposit among them", async () => {
		const node = stub()
		afterAll(() => node.stop())
		const answers = answersOf({ base: 88_000n, tips: Array(20).fill(10_000n) })
		node.set((m) => ({ result: answers[m] ?? null }))
		const { wallet, path } = sepoliaWallet({ account: ACCOUNT, rpcUrl: node.url, sendRpcUrl: node.url })
		expect(await wallet.prepareTransactionRequest({ to: ACCOUNT.address, value: 1n })).toMatchObject({
			maxPriorityFeePerGas: MIN_TIP_WEI,
			maxFeePerGas: 176_000n + MIN_TIP_WEI,
		})
		path.close()
	})
})
