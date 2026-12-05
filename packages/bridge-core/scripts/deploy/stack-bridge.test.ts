import { createPublicClient, custom } from "viem"
import { describe, expect, it } from "vitest"
import { deployerChain, deployerWalletOptions } from "./stack-bridge"

describe("deployerChain", () => {
	it("prices the deployer's sends by the fees it is given, never the endpoint's suggested tip", async () => {
		const block = { number: "0x10", hash: `0x${"1".repeat(64)}`, timestamp: "0x1", baseFeePerGas: "0x1000", transactions: [] }
		const transport = custom({ request: async ({ method }) => (method === "eth_getBlockByNumber" ? block : "0x2") })
		const l1ChainFees = { estimateFeesPerGas: async () => ({ maxFeePerGas: 1_008_192n, maxPriorityFeePerGas: 1_000_000n }) }
		const priced = (o: { l1ChainFees?: typeof l1ChainFees }) =>
			createPublicClient({
				chain: deployerChain({ chainId: 11155111, l1Rpc: "http://127.0.0.1:9", ...o }),
				transport,
			}).estimateFeesPerGas()
		expect(await priced({ l1ChainFees })).toEqual({ maxFeePerGas: 1_008_192n, maxPriorityFeePerGas: 1_000_000n })
		// Without them, viem's estimate: the endpoint's 2-wei tip under 1.2 times the base fee, as on a local network.
		expect(await priced({})).toEqual({ maxFeePerGas: 4_917n, maxPriorityFeePerGas: 2n })
	})
})

describe("deployerWalletOptions", () => {
	it("keeps a real deployer's PXE store off dataDir, so createL2Wallet puts it on tmpfs", () => {
		const base = { aztecNode: "http://127.0.0.1:1", dataDir: "/run/data" }
		expect(deployerWalletOptions({ ...base, l2Deployer: { secret: "0x01", salt: 1n } })).toEqual({
			nodeUrl: base.aztecNode,
			proverEnabled: false,
			sandboxKeysOnly: false,
		})
		expect(deployerWalletOptions({ ...base, proverEnabled: true })).toEqual({
			nodeUrl: base.aztecNode,
			proverEnabled: true,
			sandboxKeysOnly: true,
			dataDirectory: "/run/data/pxe",
		})
	})
})
