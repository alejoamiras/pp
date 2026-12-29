import { createPublicClient, custom } from "viem"
import { describe, expect, it, vi } from "vitest"
import { createL2Wallet, createNode } from "../script-bootstrap"
import { PORTAL_FACTORY_CONSTRUCTOR } from "../../src/factory-abi"
import { NodeMovedError } from "../../src/generation-bindings"
import { deployBridgeGeneration, deployerChain, deployerWalletOptions, heldNode } from "./stack-bridge"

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
			factoryArtifact: { abi: [PORTAL_FACTORY_CONSTRUCTOR], bytecode: "0xfac7041e" },
			dataDir: "/nonexistent",
		} as const
		await expect(deployBridgeGeneration(o)).rejects.toThrow(/registry 0x(7e){20} holds no registered key/)
		expect([vi.mocked(createL2Wallet).mock.calls.length, vi.mocked(createNode).mock.calls.length]).toEqual([0, 0])
	})

	it("refuses a factory artifact whose constructor is not the factory's before it starts the PXE or sends", async () => {
		const o = {
			l1Rpc: "http://127.0.0.1:9",
			aztecNode: "http://127.0.0.1:1",
			chainId: 31337,
			pool: { poolVault: `0x${"11".repeat(20)}`, asset: `0x${"12".repeat(20)}` },
			deployerKey: `0x${"01".repeat(32)}`,
			teeRegistry: `0x${"7e".repeat(20)}`,
			factoryArtifact: { abi: [], bytecode: "0xfac7041e" },
			dataDir: "/nonexistent",
		} as const
		await expect(deployBridgeGeneration(o)).rejects.toThrow(/constructor takes \(\), not/)
		expect([vi.mocked(createL2Wallet).mock.calls.length, vi.mocked(createNode).mock.calls.length]).toEqual([0, 0])
	})
})

const approved = {
	l1Registry: `0x${"a1".repeat(20)}`,
	rollup: `0x${"a2".repeat(20)}`,
	inbox: `0x${"a3".repeat(20)}`,
	outbox: `0x${"a4".repeat(20)}`,
	rollupVersion: 7n,
} as const
const addr = (a: string) => ({ toString: () => a })
/** A node-info answer; addresses in another case than `approved`'s, as a node's checksummed answer is. */
const nodeInfo = (over: { l1ChainId?: number; rollupVersion?: number; moved?: string } = {}) => {
	const a = {
		registryAddress: approved.l1Registry,
		rollupAddress: approved.rollup,
		inboxAddress: approved.inbox,
		outboxAddress: approved.outbox,
	}
	const moved = over.moved ? { [over.moved]: `0x${"0d".repeat(20)}` } : {}
	const all = { ...a, ...moved } as Record<keyof typeof a, string>
	return {
		l1ChainId: over.l1ChainId ?? 11155111,
		rollupVersion: over.rollupVersion ?? 7,
		l1ContractAddresses: Object.fromEntries(
			Object.entries(all).map(([k, v]) => [k, addr(v.toUpperCase().replace("0X", "0x"))]),
		) as Record<keyof typeof a, { toString(): string }>,
	}
}
const nodeAnswering = (...answers: ReturnType<typeof nodeInfo>[]) => {
	let i = 0
	return { getNodeInfo: vi.fn(async () => answers[Math.min(i++, answers.length - 1)]), getBlockNumber: async () => 9 }
}

describe("heldNode", () => {
	it("passes the approved identity, in any case, and every other read through", async () => {
		const node = heldNode(nodeAnswering(nodeInfo()), 11155111, approved)
		expect((await node.getNodeInfo()).rollupVersion).toBe(7)
		expect(await (node as unknown as { getBlockNumber(): Promise<number> }).getBlockNumber()).toBe(9)
	})

	it.each([
		["registry", { moved: "registryAddress" }],
		["rollup", { moved: "rollupAddress" }],
		["inbox", { moved: "inboxAddress" }],
		["outbox", { moved: "outboxAddress" }],
		["rollup version", { rollupVersion: 8 }],
		["L1 chain", { l1ChainId: 1 }],
	] as const)("refuses an answer that moved its %s, on any read", async (field, over) => {
		const node = heldNode(nodeAnswering(nodeInfo(), nodeInfo(over)), 11155111, approved)
		await node.getNodeInfo()
		const moved = node.getNodeInfo()
		await expect(moved).rejects.toBeInstanceOf(NodeMovedError)
		await expect(moved).rejects.toThrow(new RegExp(`node's ${field} `))
	})
})

describe("deployBridgeGeneration with an approved rollup", () => {
	it("refuses a node that reports another rollup before it starts the PXE, the deployer's account included", async () => {
		vi.mocked(createL2Wallet).mockClear()
		vi.mocked(createNode).mockReturnValue(nodeAnswering(nodeInfo({ moved: "registryAddress" })) as never)
		const o = {
			l1Rpc: "http://127.0.0.1:9",
			aztecNode: "http://127.0.0.1:1",
			chainId: 11155111,
			pool: { poolVault: `0x${"11".repeat(20)}`, asset: `0x${"12".repeat(20)}` },
			deployerKey: `0x${"01".repeat(32)}`,
			teeRegistry: `0x${"7e".repeat(20)}`,
			factoryArtifact: { abi: [PORTAL_FACTORY_CONSTRUCTOR], bytecode: "0xfac7041e" },
			teeKey: "optional",
			expectedRollup: approved,
			dataDir: "/nonexistent",
		} as const
		const refused = deployBridgeGeneration(o)
		await expect(refused).rejects.toBeInstanceOf(NodeMovedError)
		await expect(refused).rejects.toThrow(/node's registry 0x(0d){20} is not the approved 0x(a1){20}/)
		expect(vi.mocked(createL2Wallet).mock.calls.length).toBe(0)
	})
})
