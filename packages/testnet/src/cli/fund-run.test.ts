import type { Address, Hex } from "viem"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { GuardError } from "../errors"
import { FEE_FLOOR_WEI, needOf } from "../funding"
import { type FundClients, fundRun } from "./fund-run"

const a = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address
const DEPLOYER = a(9)
const POOL_DEPLOYER = a(5)
const expected = { l1Deployer: DEPLOYER, poolDeployer: POOL_DEPLOYER, guardian: a(1), canaryOwner: a(2), canarySender: a(3) }

/** A chain at one block where every recipient holds nothing and the deployer `deployerWei`; records each balance read. */
function chainOf(deployerWei: bigint) {
	const balanceReads: Address[] = []
	const l1 = {
		getBlockNumber: async () => 100n,
		estimateFeesPerGas: async () => ({ maxFeePerGas: FEE_FLOOR_WEI, maxPriorityFeePerGas: 1n }),
		getBalance: async ({ address }: { address: Address }) => {
			balanceReads.push(address)
			return address === DEPLOYER ? deployerWei : 0n
		},
		getTransactionCount: async () => 7,
		estimateGas: async () => 21_000n,
	}
	return { clients: { l1, send: l1 } as unknown as FundClients, balanceReads }
}

const fileWith = (pool: boolean) =>
	({ network: { l1ChainId: 11155111 }, expected, ...(pool && { pool: {} }) }) as unknown as Parameters<typeof fundRun>[0]

describe("fund's run before the key", () => {
	beforeEach(() => {
		vi.spyOn(process.stdout, "write").mockImplementation(() => true)
	})
	afterEach(() => {
		vi.restoreAllMocks()
	})

	it("plans no top-up for the pool deployer once the file's pool stands, and plans one before", async () => {
		const noKey = () => {
			throw new Error("the quote read a key")
		}
		const after = chainOf(10n ** 19n)
		await fundRun(fileWith(true), { kind: "live" }, { quote: true, topUpLimit: 10n ** 17n }, after.clients, noKey)
		expect(after.balanceReads).not.toContain(POOL_DEPLOYER)
		const before = chainOf(10n ** 19n)
		await fundRun(fileWith(false), { kind: "live" }, { quote: true, topUpLimit: 10n ** 17n }, before.clients, noKey)
		expect(before.balanceReads).toContain(POOL_DEPLOYER)
	})

	it("refuses a live plan past the run's --max-top-ups limit without reading the key", async () => {
		const loadKey = vi.fn((): Hex => `0x${"11".repeat(32)}`)
		const plan = needOf("guardian", FEE_FLOOR_WEI) + needOf("canaryOwner", FEE_FLOOR_WEI) + needOf("canarySender", FEE_FLOOR_WEI)
		const run = fundRun(fileWith(true), { kind: "live" }, { quote: false, topUpLimit: plan }, chainOf(10n ** 19n).clients, loadKey)
		await expect(run).rejects.toThrow(GuardError)
		// The plan's top-ups alone fit; their gas takes the run past the limit.
		await expect(run).rejects.toThrow(/^funds: sending 0.01503 ETH, at most 0.0000063 ETH in gas, .* over its 0.01503 ETH limit$/)
		expect(loadKey).not.toHaveBeenCalled()
	})
})
