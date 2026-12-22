import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { FunctionType } from "@aztec-labs/stdlib/abi"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { MAX_DEPTH } from "@pp/bridge-spec"
import { describe, expect, it } from "vitest"
import { OUTPUT_SEED_SLOT, withOneOutputSeed } from "../output-seed"
import { sponsoredFpcAddress } from "./payload"
import { screenedTransferCalls } from "./transfer-payload"

const TOKEN = AztecAddress.fromBigIntUnsafe(7n)
const TO = AztecAddress.fromBigIntUnsafe(9n)
const path = (n: number) => ({ index: 1, depth: 2, siblings: [3n, 4n, ...Array<bigint>(n - 2).fill(0n)] })

describe("screenedTransferCalls", () => {
	it("calls the token's transfer_private with the path whole, sponsored, with one output seed for the token", async () => {
		const p = await screenedTransferCalls({ token: TOKEN.toString() }, { to: TO, amount: 25n, label: 0xabe1n, path: path(MAX_DEPTH) })
		const call = p.calls.find((c) => c.name === "transfer_private")
		expect(call?.to.equals(TOKEN)).toBe(true)
		expect(call?.type).toBe(FunctionType.PRIVATE)
		const words = [9n, 25n, 0xabe1n, 1n, 2n, 3n, 4n, ...Array<bigint>(MAX_DEPTH - 2).fill(0n)]
		expect(call?.args.map((a) => a.toBigInt())).toEqual(words)
		expect(p.feePayer?.equals(await sponsoredFpcAddress())).toBe(true)
		const fresh = p.capsules.filter((c) => c.storageSlot.equals(OUTPUT_SEED_SLOT))
		expect(fresh.map((c) => [c.contractAddress.toString(), c.data.length, c.data[0]?.isZero()])).toEqual([[TOKEN.toString(), 1, false]])
		const seeded = withOneOutputSeed(p, TOKEN, new Fr(5n))
		const seeds = seeded.capsules.filter((c) => c.storageSlot.equals(OUTPUT_SEED_SLOT))
		expect(seeds.map((c) => [c.contractAddress.toString(), c.data.map((f) => f.toBigInt())])).toEqual([[TOKEN.toString(), [5n]]])
	})

	it("refuses a path that does not carry every sibling slot", async () => {
		const short = { to: TO, amount: 25n, label: 0xabe1n, path: path(MAX_DEPTH - 1) }
		await expect(screenedTransferCalls({ token: TOKEN.toString() }, short)).rejects.toThrow("path.siblings")
	})
})
