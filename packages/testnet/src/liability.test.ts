import type { Hex } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { describe, expect, it } from "vitest"
import { liabilityCapped, worstCost } from "./liability"

const account = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80")
const gwei = 1_000_000_000n
const sign = (nonce: number, gas: bigint, maxFee: bigint, value = 0n) =>
	account.signTransaction({
		chainId: 11155111,
		nonce,
		to: account.address,
		value,
		gas,
		maxFeePerGas: maxFee,
		maxPriorityFeePerGas: 1n,
		type: "eip1559",
	})

/** A capped transport over a fake that records each raw send it is handed. */
function capped(cap: bigint) {
	const sent: string[] = []
	const inner = (_args: never) => ({
		request: async (r: { method: string; params?: unknown }) => {
			if (r.method === "eth_sendRawTransaction") sent.push((r.params as string[])[0] as string)
			return "0x"
		},
	})
	const t = liabilityCapped(inner, cap)(undefined as never)
	const send = async (raw: Hex) => t.request({ method: "eth_sendRawTransaction", params: [raw] })
	return { send, sent }
}

describe("a run's worst-case L1 cost", () => {
	it("prices a signed send by its value, gas limit and max fee, or a legacy send by its price", async () => {
		expect(worstCost(await sign(3, 21_000n, 2n * gwei, 5n))).toEqual({ nonce: 3, wei: 5n + 21_000n * 2n * gwei })
		const legacy = await account.signTransaction({
			chainId: 11155111,
			nonce: 4,
			to: account.address,
			gas: 21_000n,
			gasPrice: 3n * gwei,
			type: "legacy",
		})
		expect(worstCost(legacy)).toEqual({ nonce: 4, wei: 21_000n * 3n * gwei })
	})

	it("refuses a blob transaction, whose blob fee its gas limit and max fee leave out", async () => {
		const blob = await account.signTransaction({
			chainId: 11155111,
			nonce: 5,
			to: account.address,
			gas: 21_000n,
			maxFeePerGas: gwei,
			maxPriorityFeePerGas: 1n,
			maxFeePerBlobGas: gwei,
			blobVersionedHashes: [`0x01${"00".repeat(31)}`],
			type: "eip4844",
		})
		expect(() => worstCost(blob)).toThrow(/^fees: a eip4844 transaction/)
	})

	it("adds costs across nonces, counts a replacement at its nonce's worst, and refuses past the cap before the send", async () => {
		const { send, sent } = capped(50_000_000n * gwei)
		await send(await sign(0, 30_000_000n, gwei))
		// A replacement raises nonce 0's worst case to 40 M gas; the run stands at 40 M, not 70 M.
		await send(await sign(0, 40_000_000n, gwei))
		// A cheaper replacement leaves nonce 0's worst case where it was.
		await send(await sign(0, 20_000_000n, gwei))
		await send(await sign(1, 10_000_000n, gwei))
		expect(sent).toHaveLength(4)
		// The run is at the cap; nonce 2 would pass it.
		await expect(send(await sign(2, 21_000n, gwei))).rejects.toMatchObject({
			guard: "fees",
			message: expect.stringMatching(/^fees: nonce 2 .* past its \d+ wei cap$/),
		})
		expect(sent).toHaveLength(4)
	})
})
