import { Buffer32 } from "@aztec-labs/foundation/buffer"
import type { ValidityBodyV1 } from "@pp/tee-policy/s1"

import { describe, expect, it } from "vitest"

import { MAX_DIGESTS_PER_NULLIFIER, ValidityCosigner } from "./cosigner"
import { Secp256k1Signer } from "./libsecp256k1-signer"
import { SignatureBudget } from "./signature-budget"
import { SignerWithBudget } from "./signer-with-budget"

type Hex = `0x${string}`
/** One hour, stated here so a changed window fails these tests. */
const HOUR = 60 * 60 * 1000
const word = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`
const upper = (h: Hex): Hex => `0x${h.slice(2).toUpperCase()}`
const body = (nullifiers: Hex[], salt = 0): ValidityBodyV1 => ({
	kind: "claims",
	linkHash: word(1),
	anchorBlockHash: word(2),
	requiredNullifiers: nullifiers,
	siloedNoteHashes: [word(1000 + salt)],
	exitMessageHashes: [],
})

function cosigner(limit: number, countsMax?: number) {
	const budget = new SignatureBudget(limit)
	const signer = new SignerWithBudget(new Secp256k1Signer(Buffer32.random()), budget)
	const clock = { now: 0 }
	return { budget, clock, validity: new ValidityCosigner(signer, countsMax, () => clock.now) }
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

	it("refuses a nullifier's fifth digest until an hour after its first, then opens a new hour from that signature", () => {
		const { validity, clock } = cosigner(20)
		const x = word(7)
		const fill = (from: number, salt: number) => {
			for (let i = 0; i < MAX_DIGESTS_PER_NULLIFIER; i++) {
				clock.now = from + i * 60_000
				expect(validity.sign(body([x], salt + i))).not.toBe("CAP_REACHED")
			}
			expect(validity.countOf(x)).toBe(MAX_DIGESTS_PER_NULLIFIER)
		}
		const first = 5 * 60_000 + 17
		fill(first, 0)
		clock.now = first + HOUR - 1
		expect(validity.sign(body([x], 10))).toBe("CAP_REACHED")
		const second = first + HOUR + 10_000
		fill(second, 20)
		for (const at of [2 * HOUR, second + HOUR - 1]) {
			clock.now = at
			expect(validity.sign(body([x], 30))).toBe("CAP_REACHED")
		}
		clock.now = second + HOUR
		expect(validity.sign(body([x], 30))).not.toBe("CAP_REACHED")
		expect(validity.countOf(x)).toBe(1)
	})

	it("counts each nullifier of a body in its own window: a capped one refuses the body and moves nothing, an open one keeps its start", () => {
		const { validity, clock, budget } = cosigner(30)
		const [a, b, c, d] = [word(21), word(22), word(23), word(24)]
		validity.sign(body([b], 0))
		validity.sign(body([d], 1))
		const t1 = HOUR + 1_000
		clock.now = t1
		for (let i = 0; i < MAX_DIGESTS_PER_NULLIFIER; i++) validity.sign(body([a], 10 + i))
		validity.sign(body([c], 20))
		const left = budget.remaining()
		for (const order of [
			[a, b],
			[b, a],
		])
			expect(validity.sign(body(order, 30))).toBe("CAP_REACHED")
		expect([validity.countOf(a), validity.countOf(b), budget.remaining()]).toEqual([MAX_DIGESTS_PER_NULLIFIER, 0, left])

		const t2 = t1 + 30 * 60_000
		clock.now = t2
		expect(validity.sign(body([c, d], 40))).not.toBe("CAP_REACHED")
		expect([validity.countOf(c), validity.countOf(d)]).toEqual([2, 1])
		clock.now = t1 + HOUR
		expect([validity.countOf(c), validity.countOf(d)]).toEqual([0, 1])
		clock.now = t2 + HOUR
		expect(validity.countOf(d)).toBe(0)
	})

	it("answers a body it signed again for nothing and counts nothing, at the cap and after the hour", () => {
		const { validity, budget, clock } = cosigner(10)
		const x = word(8)
		const first = validity.sign(body([x], 0))
		for (let i = 1; i < MAX_DIGESTS_PER_NULLIFIER; i++) validity.sign(body([x], i))
		const left = budget.remaining()
		expect(validity.sign(body([x], 0))).toEqual(first)
		clock.now = HOUR
		expect(validity.sign(body([x], 0))).toEqual(first)
		expect([budget.remaining(), validity.countOf(x)]).toEqual([left, 0])
	})

	it("answers every body it signed, replayed in the order signed, for nothing, once the budget is spent", () => {
		const { validity, budget } = cosigner(6)
		const bodies = [1, 2, 3, 4, 5, 6].map((n) => body([word(n)]))
		const first = bodies.map((b) => validity.sign(b))
		for (let pass = 0; pass < 2; pass++) expect(bodies.map((b) => validity.sign(b))).toEqual(first)
		expect([budget.remaining(), validity.size.memo, ...[1, 2, 3, 4, 5, 6].map((n) => validity.countOf(word(n)))]).toEqual([
			0, 6, 1, 1, 1, 1, 1, 1,
		])
	})

	it("drops the least recently signed nullifier's count past its bound, a count within its hour included", () => {
		const { validity } = cosigner(10, 2)
		for (const n of [1, 2, 1, 3]) validity.sign(body([word(n)], n * 10 + validity.countOf(word(n))))
		expect(validity.size.nullifiers).toBe(2)
		expect([validity.countOf(word(1)), validity.countOf(word(2)), validity.countOf(word(3))]).toEqual([2, 0, 1])
	})

	it("keeps a live count when another nullifier of the same body pushes it out of a full map", () => {
		const { validity } = cosigner(20, 2)
		const [a, b, c] = [word(1), word(2), word(3)]
		for (let i = 0; i < MAX_DIGESTS_PER_NULLIFIER - 1; i++) validity.sign(body([a], i))
		validity.sign(body([b], 10))
		validity.sign(body([c, a], 20))
		expect([validity.countOf(a), validity.countOf(b), validity.countOf(c)]).toEqual([MAX_DIGESTS_PER_NULLIFIER, 0, 1])
		expect(validity.sign(body([a], 30))).toBe("CAP_REACHED")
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
