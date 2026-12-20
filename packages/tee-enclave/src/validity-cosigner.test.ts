import { Buffer32 } from "@aztec-labs/foundation/buffer"
import type { ValidityBodyV1 } from "@pp/bridge-spec/aztec/validity"

import { describe, expect, it } from "vitest"

import { MAX_DIGESTS_PER_NULLIFIER, ValidityCosigner } from "./cosigner"
import { Secp256k1Signer } from "./libsecp256k1-signer"
import { SignatureBudget } from "./signature-budget"
import { SignerWithBudget } from "./signer-with-budget"

type Hex = `0x${string}`
const word = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`
const upper = (h: Hex): Hex => `0x${h.slice(2).toUpperCase()}`
const body = (nullifiers: Hex[], salt = 0): ValidityBodyV1 => ({
	linkHash: word(1),
	anchorBlockHash: word(2),
	requiredNullifiers: nullifiers,
	siloedNoteHashes: [word(1000 + salt)],
	exitMessageHashes: [],
})

function cosigner(limit: number, limits?: { memo: number; nullifiers: number }) {
	const budget = new SignatureBudget(limit)
	const signer = new SignerWithBudget(new Secp256k1Signer(Buffer32.random()), budget)
	return { budget, validity: new ValidityCosigner(signer, limits) }
}

describe("ValidityCosigner", () => {
	it("counts a nullifier once per body, whatever its hex case or how often the body names it", () => {
		const { validity } = cosigner(10)
		const x = word(0xabc)
		validity.sign(body([x, upper(x)]))
		expect(validity.countOf(x)).toBe(1)
		for (let i = 1; i < MAX_DIGESTS_PER_NULLIFIER; i++) validity.sign(body([upper(x)], i))
		expect(validity.sign(body([x], 99))).toBe("CAP_REACHED")
	})

	it("drops the oldest signed body past its memo bound, and signs a repeat of it again", () => {
		const { validity, budget } = cosigner(10, { memo: 2, nullifiers: 100 })
		const [a, b, c] = [1, 2, 3].map((n) => body([word(n)]))
		const first = validity.sign(a!)
		validity.sign(b!)
		validity.sign(c!)
		expect(validity.size.memo).toBe(2)
		expect(validity.sign(a!)).toEqual(first)
		expect([budget.remaining(), validity.countOf(word(1))]).toEqual([6, 2])
	})

	it("drops the least recently signed nullifier's count past its bound", () => {
		const { validity } = cosigner(10, { memo: 100, nullifiers: 2 })
		for (const n of [1, 2, 1, 3]) validity.sign(body([word(n)], n * 10 + validity.countOf(word(n))))
		expect(validity.size.nullifiers).toBe(2)
		expect([validity.countOf(word(1)), validity.countOf(word(2)), validity.countOf(word(3))]).toEqual([2, 0, 1])
	})

	it("signs no body that requires no nullifier", () => {
		const { validity, budget } = cosigner(10)
		expect(() => validity.sign(body([]))).toThrow("requiredNullifiers")
		expect([budget.remaining(), validity.size.memo]).toEqual([10, 0])
	})

	it("remembers and counts nothing for a body the spent budget refuses", () => {
		const { validity } = cosigner(1)
		validity.sign(body([word(1)]))
		expect(() => validity.sign(body([word(2)]))).toThrow("signature budget exhausted")
		expect([validity.countOf(word(2)), validity.size.memo]).toEqual([0, 1])
	})
})
