import { createPublicClient, custom } from "viem"
import { describe, expect, it, vi } from "vitest"
import { createL2Wallet, createNode } from "../script-bootstrap"
import { deployBridgeGeneration, deployerChain, deployerWalletOptions } from "./stack-bridge"

// The registry check reads through the L1 public client alone; the PXE and node must never start.
const logged: unknown[] = []
vi.mock("../script-bootstrap", async (importOriginal) => ({
	...(await importOriginal<typeof import("../script-bootstrap")>()),
	createL1Clients: () => ({ pub: { getContractEvents: async () => logged, readContract: async () => true }, wallet: {} }),
	createL2Wallet: vi.fn(),
	createNode: vi.fn(),
}))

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

describe("deployBridgeGeneration", () => {
	it("refuses an enclave registry that holds no key before it starts the PXE or sends", async () => {
		const o = {
			l1Rpc: "http://127.0.0.1:9",
			aztecNode: "http://127.0.0.1:1",
			chainId: 31337,
			pool: { poolVault: `0x${"11".repeat(20)}`, asset: `0x${"12".repeat(20)}` },
			deployerKey: `0x${"01".repeat(32)}`,
			teeRegistry: `0x${"7e".repeat(20)}`,
			dataDir: "/nonexistent",
		} as const
		await expect(deployBridgeGeneration(o)).rejects.toThrow(/registry 0x(7e){20} holds no registered key/)
		expect([vi.mocked(createL2Wallet).mock.calls.length, vi.mocked(createNode).mock.calls.length]).toEqual([0, 0])
	})
})
