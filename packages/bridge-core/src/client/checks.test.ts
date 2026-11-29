import { describe, expect, it } from "vitest"
import { ASSET, bridgeSpend, CLAIM_KEY, fakePool, PORTAL, randomRecipient } from "../test/client-fakes"
import { assertBridgeSpend, snapshotSpend } from "./checks"
import type { PreparedBridgeSpend } from "./types"

const shape = { code: "SPEND_MISMATCH", check: "shape" }

describe("snapshotSpend", () => {
	it("refuses a hex field that is not a hex string, a list of the wrong kind or length, and a note that is not an object", async () => {
		const s = await bridgeSpend(await randomRecipient())
		const forged: Partial<Record<keyof PreparedBridgeSpend, unknown>>[] = [
			{ processor: "0xzz" },
			{ processor: ["0x12"] },
			{ proof: { ...s.proof, pA: [1n, 2n, 3n] } },
			{ proof: { ...s.proof, pubSignals: {} } },
			{ noteData: [Object.assign(() => {}, { hint: "0x01", data: "0x02" })] },
		]
		for (const f of forged)
			expect(() => snapshotSpend({ ...s, ...f } as PreparedBridgeSpend), Object.keys(f)[0]).toThrow(expect.objectContaining(shape))
	})
})

describe("assertBridgeSpend", () => {
	it("refuses a secret hash of more than 64 digits, even one whose extra digit is a leading zero", async () => {
		const s = snapshotSpend(await bridgeSpend(await randomRecipient()))
		const padded = { ...s, secretHash: `0x0${s.secretHash.slice(2)}` as const }
		const prefixed = { ...s, secretHash: `a${s.secretHash}` as `0x${string}` }
		for (const bad of [padded, prefixed])
			await expect(assertBridgeSpend(bad, fakePool(), CLAIM_KEY, { portal: PORTAL, asset: ASSET })).rejects.toMatchObject({
				code: "SPEND_MISMATCH",
				check: "secretHash",
			})
	})
})
