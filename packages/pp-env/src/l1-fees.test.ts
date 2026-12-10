import { afterAll, describe, expect, it } from "bun:test"
import { createPublicClient, createWalletClient, custom, maxUint256, toHex } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import {
	FeeCapError,
	l1ChainFees,
	l1FeesPerGas,
	l1Quote,
	MAX_TIP_WEI,
	MIN_TIP_WEI,
	nextBaseFee,
	OPS_FEE_CAP_WEI,
	outbid,
} from "./l1-fees.ts"
import { stub } from "./send-path.fixtures.ts"
import { sepolia } from "./sepolia/chain.ts"
import { sepoliaWallet } from "./sepolia/wallet.ts"

const ACCOUNT = privateKeyToAccount(`0x${"11".repeat(32)}`)

/**
 * A Sepolia endpoint as ours answered on 5 December: a 2-wei suggested tip, whatever the blocks pay.
 * `tips` are the blocks' 25th-percentile tips, `base` the next block's base fee.
 */
function answersOf(o: { base: bigint; tips: bigint[]; used?: bigint }): Record<string, unknown> {
	return {
		eth_chainId: toHex(11155111),
		eth_maxPriorityFeePerGas: "0x2",
		eth_getBlockByNumber: {
			number: "0x10",
			hash: `0x${"1".repeat(64)}`,
			timestamp: "0x1",
			baseFeePerGas: toHex(o.base),
			gasUsed: toHex(o.used ?? 30_000_000n),
			gasLimit: toHex(60_000_000n),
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

/** `o`'s endpoint, which serves none of the `unserved` methods. */
function endpoint(o: { base: bigint; tips: bigint[]; used?: bigint }, unserved: string[] = []) {
	const answers = answersOf(o)
	return custom({
		request: async ({ method }: { method: string }) => {
			if (method in answers && !unserved.includes(method)) return answers[method]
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

	it("refuse before signing when the price with its headroom passes an operational cap, and clamp a pause's to its own", async () => {
		const cap = 1_000_000_000n
		// Under the cap only with the headroom cut, which would leave a 1-wei tip near it: refused whole.
		const near = endpoint({ base: 499_999_999n, tips: Array(20).fill(10_000n) })
		expect(await prepared(near, l1ChainFees(cap)).catch((e: Error) => [e.name, e.message])).toEqual([
			"FeeCapError",
			`a send now takes a max fee of 1000999998 wei (twice the next base fee of 499999999 wei, plus a 1000000 wei tip), above its cap of ${cap} wei`,
		])
		const fits = endpoint({ base: 499_000_000n, tips: Array(20).fill(10_000n) })
		expect(await prepared(fits, l1ChainFees(cap))).toMatchObject({ maxFeePerGas: 999_000_000n, maxPriorityFeePerGas: MIN_TIP_WEI })
		// A pause signs whatever the price: its max fee held to 9 gwei, its tip never above that.
		const spike = endpoint({ base: 12n * cap, tips: Array(20).fill(20n * cap) })
		expect(await prepared(spike, l1ChainFees(9n * cap, "clamp"))).toMatchObject({
			maxFeePerGas: 9n * cap,
			maxPriorityFeePerGas: 9n * cap,
		})
	})

	it("hold the tip to 9 gwei under any cap, and price a pause from the latest block when the fee history fails", async () => {
		const gwei = 1_000_000_000n
		// The pool deploy's sends after forge carry no cap, yet their tip stops at 9 gwei in a spike that pays 20.
		const spike = createPublicClient({ transport: endpoint({ base: 50n * gwei, tips: Array(20).fill(20n * gwei) }) })
		expect(await l1FeesPerGas(spike, maxUint256)).toEqual({
			maxFeePerGas: 100n * gwei + MAX_TIP_WEI,
			maxPriorityFeePerGas: MAX_TIP_WEI,
		})
		// A pause still signs, at the floor tip over the latest block's base fee; an operational send does not.
		const blind = createPublicClient({ transport: endpoint({ base: 3n * gwei, tips: [] }, ["eth_feeHistory"]) })
		expect(await l1FeesPerGas(blind, 9n * gwei, "clamp")).toEqual({
			maxFeePerGas: 6n * gwei + MIN_TIP_WEI,
			maxPriorityFeePerGas: MIN_TIP_WEI,
		})
		expect(await l1FeesPerGas(blind, OPS_FEE_CAP_WEI).catch((e: Error) => e.message)).toMatch(/eth_feeHistory/)
	})

	it("quote the next base fee they priced against, from the history or as EIP-1559 sets it after the latest block", async () => {
		const gwei = 1_000_000_000n
		expect([
			nextBaseFee(8n * gwei, 60n, 60n),
			nextBaseFee(8n * gwei, 0n, 60n),
			nextBaseFee(8n * gwei, 30n, 60n),
			nextBaseFee(7n, 31n, 60n),
		]).toEqual([9n * gwei, 7n * gwei, 8n * gwei, 8n])
		const fine = createPublicClient({ transport: endpoint({ base: 3n * gwei, tips: Array(20).fill(10_000n) }) })
		expect(await l1Quote(fine, 9n * gwei, "clamp")).toMatchObject({ nextBaseFeePerGas: 3n * gwei })
		// A full latest block: the next pays an eighth more, which the pause prices from and says it priced against.
		const full = createPublicClient({ transport: endpoint({ base: 8n * gwei, tips: [], used: 60_000_000n }, ["eth_feeHistory"]) })
		expect(await l1Quote(full, 30n * gwei, "clamp")).toEqual({
			maxFeePerGas: 18n * gwei + MIN_TIP_WEI,
			maxPriorityFeePerGas: MIN_TIP_WEI,
			nextBaseFeePerGas: 9n * gwei,
		})
		const seen: bigint[] = []
		await prepared(
			endpoint({ base: 3n * gwei, tips: [] }),
			l1ChainFees(9n * gwei, "clamp", (q) => seen.push(q.nextBaseFeePerGas)),
		)
		expect(seen).toEqual([3n * gwei])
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
		const at = (base: bigint) => {
			const answers = answersOf({ base, tips: Array(20).fill(10_000n) })
			node.set((m) => ({ result: answers[m] ?? null }))
		}
		const prepare = async (feeCap?: bigint) => {
			const { wallet, path } = sepoliaWallet({ account: ACCOUNT, rpcUrl: node.url, sendRpcUrl: node.url, ...(feeCap && { feeCap }) })
			const out = await wallet.prepareTransactionRequest({ to: ACCOUNT.address, value: 1n }).catch((e: Error) => e.name)
			path.close()
			return out
		}
		at(88_000n)
		expect(await prepare()).toMatchObject({ maxPriorityFeePerGas: MIN_TIP_WEI, maxFeePerGas: 176_000n + MIN_TIP_WEI })
		// The pool deploy's sends after forge's lift the cap alone: past 1 gwei they still go, at the floor tip, not 2 wei.
		at(5_000_000_000n)
		expect(await prepare()).toBe("FeeCapError")
		expect(await prepare(maxUint256)).toMatchObject({ maxPriorityFeePerGas: MIN_TIP_WEI, maxFeePerGas: 10_000_000_000n + MIN_TIP_WEI })
	})
})
