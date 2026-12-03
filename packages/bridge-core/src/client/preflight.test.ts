import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { ProtocolContractAddress } from "@aztec-labs/protocol-contracts"
import { deriveStorageSlotInMap } from "@aztec-labs/stdlib/hash"
import { GasFees } from "@aztec-labs/stdlib/gas"
import type { ExecutionPayload } from "@aztec-labs/stdlib/tx"
import { describe, expect, it, vi } from "vitest"
import { DEPLOYMENT, offCurveAddress, randomRecipient } from "../test/client-fakes"
import { sponsoredFpcAddress } from "./payload"
import { assertSponsorCovers, assertSponsorHolds, PREFLIGHT_TTL_MS, Preflights, preflight } from "./preflight"

/**
 * A node whose sponsor holds `balance`. A send's fee limit there is 18,000: the per-transaction limits (1,000 DA,
 * 2,000 L2 gas) at the predicted fee with the higher L2 price, (1, 5), times 1.5 rounded up per dimension, (2, 8).
 */
const feeNode = (balance: bigint, predicted = [new GasFees(2, 3), new GasFees(1, 5)], current = new GasFees(4, 6)) => ({
	getPublicStorageAt: vi.fn(async () => new Fr(balance)),
	getNodeInfo: vi.fn(async () => ({ txsLimits: { gas: { daGas: 1_000, l2Gas: 2_000 } } }) as never),
	getPredictedMinFees: vi.fn(async () => predicted),
	getCurrentMinFees: vi.fn(async () => current),
})
const LIMIT = 18_000n

async function setup(o: { listed?: boolean; fpc?: bigint; simulates?: boolean; network?: readonly [number, bigint] } = {}) {
	const recipient = await randomRecipient()
	const [chainId, version] = o.network ?? [DEPLOYMENT.chainId, DEPLOYMENT.rollupVersion]
	const wallet = {
		getChainInfo: vi.fn(async () => ({ chainId: new Fr(chainId), version: new Fr(version) })),
		getAccounts: vi.fn(async () => (o.listed === false ? [] : [{ alias: "", item: recipient }])),
		simulateTx: vi.fn(async (_p: ExecutionPayload, _o: { from: unknown }) => {
			if (o.simulates === false) throw new Error("cannot deploy")
			return {} as never
		}),
	}
	// The Fee Juice balance slot the node is asked for; an FPC that is absent holds nothing.
	const node = feeNode(o.fpc ?? 10n ** 18n)
	const preflights = new Preflights()
	const ctx = { deployment: DEPLOYMENT, node, preflights }
	const code = (r = recipient) =>
		preflight(ctx, { recipient: r, wallet }).then(
			() => "ok",
			(e: { code: string }) => e.code,
		)
	return { recipient, wallet, node, preflights, code }
}

describe("preflight", () => {
	it("records the recipient once an empty transaction from it, paid by the SponsoredFPC, simulates", async () => {
		const t = await setup()
		expect(await t.code()).toBe("ok")
		const fpc = await sponsoredFpcAddress()
		const slot = await deriveStorageSlotInMap(new Fr(1), fpc)
		expect(t.node.getPublicStorageAt).toHaveBeenCalledWith("latest", ProtocolContractAddress.FeeJuice, slot)
		const [payload, opts] = t.wallet.simulateTx.mock.calls[0]!
		expect(payload.feePayer?.equals(fpc)).toBe(true)
		expect(opts.from).toEqual(t.recipient)
		expect(() => t.preflights.require(DEPLOYMENT.id, t.recipient)).not.toThrow()
	})

	it.each([
		["an invalid point", {}, "RECIPIENT_INVALID"],
		["a wallet on another L1 chain", { network: [1, DEPLOYMENT.rollupVersion] }, "CHAIN_MISMATCH"],
		["a wallet on another rollup version", { network: [DEPLOYMENT.chainId, 2n] }, "CHAIN_MISMATCH"],
		["an address the wallet lacks", { listed: false }, "RECIPIENT_NOT_IN_WALLET"],
		["a network whose SponsoredFPC holds no Fee Juice", { fpc: 0n }, "SPONSOR_SHORT"],
		["a SponsoredFPC holding one unit less than a send's fee floor", { fpc: LIMIT - 1n }, "SPONSOR_SHORT"],
		["an account whose sponsored transaction cannot simulate", { simulates: false }, "FEE_PATH_FAILED"],
	] as const)("refuses %s and records nothing", async (name, o, expected) => {
		const t = await setup(o)
		const r = name === "an invalid point" ? await offCurveAddress() : t.recipient
		expect(await t.code(r)).toBe(expected)
		expect(() => t.preflights.require(DEPLOYMENT.id, r)).toThrow(expect.objectContaining({ code: "PREFLIGHT_REQUIRED" }))
	})
})

describe("the sponsor's fee floor", () => {
	const code = (node: ReturnType<typeof feeNode>) =>
		assertSponsorCovers(node).then(
			() => "ok",
			(e: { code: string }) => e.code,
		)

	it("holds a sponsor to the exact limit it is given, and refuses an empty one even at a zero limit", async () => {
		const held = (balance: bigint, limit: bigint) =>
			assertSponsorHolds(feeNode(balance), limit).then(
				() => "ok",
				(e: { code: string }) => e.code,
			)
		expect(await Promise.all([held(7n, 7n), held(6n, 7n), held(1n, 0n), held(0n, 0n)])).toEqual([
			"ok",
			"SPONSOR_SHORT",
			"ok",
			"SPONSOR_SHORT",
		])
	})

	it("passes a sponsor holding exactly a send's fee floor, and refuses one unit less", async () => {
		expect([await code(feeNode(LIMIT)), await code(feeNode(LIMIT - 1n))]).toEqual(["ok", "SPONSOR_SHORT"])
	})

	it("takes the current minimum fee when the node predicts none or predates the prediction, and fails on any other error", async () => {
		// (4, 6) times 1.5 is (6, 9): 6 × 1,000 + 9 × 2,000.
		expect([await code(feeNode(23_999n, [])), await code(feeNode(24_000n, []))]).toEqual(["SPONSOR_SHORT", "ok"])
		const failing = (balance: bigint, e: Error) => {
			const node = feeNode(balance)
			node.getPredictedMinFees.mockRejectedValue(e)
			return node
		}
		// The words aztec.js's JSON-RPC client throws for a node without the method.
		const missing = new Error("Error 400 from server n: Method not found: node_getPredictedMinFees")
		const coded = new Error("rpc", { cause: { code: -32601 } })
		expect(await Promise.all([code(failing(23_999n, missing)), code(failing(24_000n, coded))])).toEqual(["SPONSOR_SHORT", "ok"])
		await expect(assertSponsorCovers(failing(10n ** 18n, new Error("Error 503 from server n: busy")))).rejects.toThrow("503")
	})

	it("refuses an empty sponsor where fees read zero, and a node advertising no per-transaction gas", async () => {
		expect(await code(feeNode(0n, [new GasFees(0, 0)]))).toBe("SPONSOR_SHORT")
		for (const gas of [
			{ daGas: 0, l2Gas: 2_000 },
			{ daGas: 1_000, l2Gas: 0 },
		]) {
			const node = feeNode(10n ** 18n)
			node.getNodeInfo.mockResolvedValue({ txsLimits: { gas } } as never)
			await expect(assertSponsorCovers(node)).rejects.toThrow("no per-transaction gas")
			// Through the client's boundary, a node misreporting its limits is a failed read.
			const t = await setup()
			t.node.getNodeInfo.mockResolvedValue({ txsLimits: { gas } } as never)
			expect(await t.code()).toBe("RPC_FAILED")
		}
	})
})

describe("the preflight record", () => {
	const required = expect.objectContaining({ code: "PREFLIGHT_REQUIRED" })
	const network = { chainId: BigInt(DEPLOYMENT.chainId), version: DEPLOYMENT.rollupVersion }

	it("lives until just before its expiry, and stays gone once expired even when the clock steps back", async () => {
		const t = await setup()
		let now = 1_000
		const p = new Preflights(() => now)
		p.record(DEPLOYMENT.id, t.recipient, t.wallet, network)
		now += PREFLIGHT_TTL_MS - 1
		expect(() => p.require(DEPLOYMENT.id, t.recipient)).not.toThrow()
		now += 1
		expect(() => p.require(DEPLOYMENT.id, t.recipient)).toThrow(required)
		now -= 1
		expect(() => p.require(DEPLOYMENT.id, t.recipient)).toThrow(required)
	})

	it("is consumed once", async () => {
		const t = await setup()
		const p = new Preflights()
		p.record(DEPLOYMENT.id, t.recipient, t.wallet, network)
		await p.consume(DEPLOYMENT.id, t.recipient)
		await expect(p.consume(DEPLOYMENT.id, t.recipient)).rejects.toMatchObject({ code: "PREFLIGHT_REQUIRED" })
	})
})
