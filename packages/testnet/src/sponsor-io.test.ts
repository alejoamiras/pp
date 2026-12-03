import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { generateClaimSecret } from "@aztec-labs/aztec.js/ethereum"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { sponsoredFpcAddress } from "@pp/bridge-core"
import {
	type Address,
	encodeAbiParameters,
	encodeEventTopics,
	type Hash,
	type Hex,
	type PublicClient,
	TransactionReceiptNotFoundError,
} from "viem"
import { describe, expect, it } from "vitest"
import { FEE_JUICE_PORTAL_ABI, type TopUpJournal } from "./sponsor"
import { assertSponsorFunded, claimPayment, feeShortfall, l1Io, l2Io, secretHashOf } from "./sponsor-io"

const A = (n: number): Address => `0x${n.toString(16).padStart(40, "0")}`
const W = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`
const [PORTAL, DEPLOYER, OTHER] = [A(0xaa), A(0xbb), A(0xcc)]

const J: TopUpJournal = {
	chainId: 11155111,
	portal: PORTAL,
	deployer: DEPLOYER,
	to: W(1),
	mints: 3,
	amount: "3000",
	secret: W(2),
	secretHash: W(3),
	depositNonce: 9,
	fromBlock: "100",
}

/** One DepositToAztecPublic log as a node returns it, for the journal's arguments unless told otherwise. */
function log(o: { block: bigint; tx: Hash; key: Hex; index: bigint; address?: Address; amount?: bigint }) {
	return {
		address: o.address ?? PORTAL,
		topics: encodeEventTopics({ abi: FEE_JUICE_PORTAL_ABI, eventName: "DepositToAztecPublic", args: { to: J.to } }),
		data: encodeAbiParameters(
			[{ type: "uint256" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }],
			[o.amount ?? BigInt(J.amount), J.secretHash, o.key, o.index],
		),
		blockNumber: o.block,
		blockHash: W(0xb10c),
		transactionHash: o.tx,
		transactionIndex: 0,
		logIndex: 0,
		removed: false,
	}
}

describe("findDeposit", () => {
	it("takes only the deployer's transaction at the journal's nonce, searching every window up to the block asked", async () => {
		const logs = [
			log({ block: 150n, tx: W(0xc0), key: W(0xc1), index: 1n }),
			log({ block: 160n, tx: W(0xd0), key: W(0xd1), index: 2n, address: A(0xee) }),
			log({ block: 170n, tx: W(0xd8), key: W(0xd9), index: 3n, amount: 1n }),
			log({ block: 180n, tx: W(0xe0), key: W(0xe1), index: 4n }),
			log({ block: 5_200n, tx: W(0xf0), key: W(0xf1), index: 5n }),
		]
		const txs: Record<Hex, { from: Address; nonce: number }> = {
			[W(0xc0)]: { from: OTHER, nonce: 9 },
			[W(0xe0)]: { from: DEPLOYER, nonce: 8 },
			[W(0xf0)]: { from: DEPLOYER, nonce: 9 },
		}
		const windows: [bigint, bigint][] = []
		const l1 = {
			getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
				windows.push([fromBlock, toBlock])
				return logs.filter((l) => l.blockNumber >= fromBlock && l.blockNumber <= toBlock)
			},
			getTransaction: async ({ hash }: { hash: Hex }) => txs[hash],
			getBlockNumber: async () => 5_300n,
		} as unknown as PublicClient
		const io = l1Io({
			l1,
			send: l1,
			sender: { wallet: {} } as never,
			deployer: DEPLOYER,
			c: { portal: PORTAL, fee: A(1), handler: A(2), inbox: A(3), mintAmount: 1000n },
		})
		expect(await io.findDeposit(J, 5_199n)).toBeUndefined()
		expect(windows).toEqual([
			[100n, 5_099n],
			[5_100n, 5_199n],
		])
		expect(await io.findDeposit(J, "latest")).toEqual({ txHash: W(0xf0), key: W(0xf1), index: 5n, block: 5_200n })
	})
})

describe("hasReceipt", () => {
	it("reads a missing receipt as none, and lets every other failure through", async () => {
		const io = (fail?: Error) =>
			l1Io({
				l1: {
					getTransactionReceipt: async () => {
						if (fail) throw fail
						return {}
					},
				} as unknown as PublicClient,
				send: {} as PublicClient,
				sender: { wallet: {} } as never,
				deployer: DEPLOYER,
				c: { portal: PORTAL, fee: A(1), handler: A(2), inbox: A(3), mintAmount: 1000n },
			})
		expect(await io().hasReceipt(W(1))).toBe(true)
		expect(await io(new TransactionReceiptNotFoundError({ hash: W(1) })).hasReceipt(W(1))).toBe(false)
		await expect(io(new Error("rate limited")).hasReceipt(W(1))).rejects.toThrow("rate limited")
	})
})

describe("claimState", () => {
	it("names the deepest block at which the node shows the message consumed", async () => {
		const TAGS = ["latest", "checkpointed", "proven", "finalized"]
		const state = async (consumedTo: number, inTree = true) => {
			const node = {
				getL1ToL2MessageMembershipWitness: async () => (inTree ? [0n, {}] : undefined),
				findLeavesIndexes: async (tag: string) => [TAGS.indexOf(tag) < consumedTo ? 1n : undefined],
			}
			const j = { ...J, deposit: { txHash: W(9), key: W(10), index: "1", block: "5" } }
			return l2Io({} as never, node as never, W(1), "sponsor").io.claimState(j)
		}
		expect(await Promise.all([0, 1, 2, 3, 4].map((n) => state(n)))).toEqual([
			"found",
			"consuming",
			"checkpointed",
			"proven",
			"finalized",
		])
		expect(await state(0, false)).toBe("missing")
	})
})

describe("claimPending", () => {
	it("counts a claim the node holds pending or only in a proposed block as live, and a mined or dropped one as not", async () => {
		const live = async (status: string) => {
			const node = { getTxReceipt: async () => ({ status }) }
			return l2Io({} as never, node as never, W(1), "sponsor").io.claimPending(W(2))
		}
		const statuses = ["pending", "proposed", "checkpointed", "proven", "finalized", "dropped"]
		expect(await Promise.all(statuses.map(live))).toEqual([true, true, false, false, false, false])
	})
})

describe("who pays", () => {
	it("pays a claim to the L2 deployer with itself under sender, any other from its balance, and every claim from the sponsor otherwise", () => {
		const DEPLOYER_L2 = W(0xd1)
		expect([
			claimPayment("sponsor", DEPLOYER_L2, DEPLOYER_L2),
			claimPayment("sender", DEPLOYER_L2.toUpperCase().replace("0X", "0x") as Hex, DEPLOYER_L2),
			claimPayment("sender", W(0xd2), DEPLOYER_L2),
		]).toEqual(["sponsor", "self", "balance"])
	})

	it("asks a self-paid claim to leave a second claim's fee limit, and a balance-paid one to hold one", () => {
		expect([feeShortfall("self", 150n, 50n, 100n), feeShortfall("self", 149n, 50n, 100n)]).toEqual([0n, 1n])
		expect([feeShortfall("balance", 1n, 101n, 100n), feeShortfall("balance", 10n ** 30n, 99n, 100n)]).toEqual([0n, 1n])
		expect(feeShortfall("self", 10n ** 30n, 0n, 100n)).toBe(0n)
	})
})

describe("a sender-paid preflight", () => {
	const DEPLOYER_L2 = W(0xd1)
	const LIMIT = 100n
	/** Every Fee Juice balance at 0, the SponsoredFPC's included, and a deployed deployer whose sends may charge `LIMIT`. */
	const preflight = (to: Hex, amount: bigint, deployed = true, pay: "sponsor" | "sender" = "sender") => {
		const node = { getPublicStorageAt: async () => new Fr(0n) }
		const opened = {
			dev: { wallet: { completeFeeOptions: async () => ({ gasSettings: { getFeeLimit: () => new Fr(LIMIT) } }) } },
			from: { address: AztecAddress.fromStringUnsafe(DEPLOYER_L2), deployed: async () => deployed },
		}
		const d = { expected: { l2Deployer: DEPLOYER_L2 } }
		return l2Io(d as never, node as never, W(1), pay, async () => opened as never).io.preflight(to, amount)
	}
	const refusal = (p: Promise<unknown>) =>
		p.then(
			() => "passed",
			(e: Error) => e.message,
		)

	it("needs nothing of the SponsoredFPC, and checks the deployer's Fee Juice against the fee limit as the payment says", async () => {
		expect(await refusal(preflight(DEPLOYER_L2, 2n * LIMIT))).toBe("passed")
		expect(await refusal(preflight(DEPLOYER_L2, 2n * LIMIT - 1n))).toMatch(/^funds: .* cover two claims' fee limits, 200, .*: 1 short$/)
		expect(await refusal(preflight(W(0xd2), 10n ** 30n))).toMatch(
			/^funds: the L2 deployer holds 0 Fee Juice, under one claim's fee limit 100/,
		)
		expect(await refusal(preflight(DEPLOYER_L2, 2n * LIMIT, false))).toMatch(/^account: the L2 deployer .* is not deployed/)
		// The same deployer with the SponsoredFPC paying is refused for the sponsor's empty balance.
		expect(await refusal(preflight(DEPLOYER_L2, 2n * LIMIT, true, "sponsor"))).toMatch(/^funds: the SponsoredFPC .* holds no Fee Juice/)
	})
})

describe("secretHashOf", () => {
	it("gives the hash generateClaimSecret pairs with its secret, and none for a secret that is no field element", async () => {
		const [secret, hash] = await generateClaimSecret()
		expect(await secretHashOf(secret.toString() as Hex)).toBe(hash.toString())
		for (const bad of ["0x2g", `0x${"f".repeat(64)}`, "secret"]) expect(await secretHashOf(bad as Hex), bad).toBeUndefined()
	})
})

describe("assertSponsorFunded", () => {
	it("refuses a SponsoredFPC that holds no Fee Juice, and names it otherwise", async () => {
		const node = (balance: bigint) => ({ getPublicStorageAt: async () => new Fr(balance) }) as never
		await expect(assertSponsorFunded(node(0n))).rejects.toThrow(/^funds: the SponsoredFPC .* holds no Fee Juice/)
		expect((await assertSponsorFunded(node(1n))).toString()).toBe((await sponsoredFpcAddress()).toString())
	})
})
