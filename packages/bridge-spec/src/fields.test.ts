import { describe, expect, it } from "vitest"
import { assertField, assertRange, BN254_P, hexBytes, SpecRangeError } from "./fields"

const caught = (f: () => unknown): SpecRangeError => {
	try {
		f()
	} catch (e) {
		if (e instanceof SpecRangeError) return e
		throw e
	}
	throw new Error("no error")
}

describe("a rejected input", () => {
	it("names its rule and field, and carries its value only when the field is not secret", () => {
		const shown = caught(() => assertRange(5n, 0n, 1n, "AmountOutOfRange", "amount"))
		expect([String(shown), shown.code, shown.field, shown.value]).toEqual([
			"SpecRangeError: AmountOutOfRange: amount = 5",
			"AmountOutOfRange",
			"amount",
			"5",
		])
		const field = caught(() => assertField(BN254_P, "nullifier"))
		expect([field.message, field.value]).toEqual([`FieldOutOfRange: nullifier = ${BN254_P}`, String(BN254_P)])
		const secret = caught(() => assertField(BN254_P, "claimSalt", true))
		expect([secret.message, secret.value]).toEqual(["FieldOutOfRange: claimSalt", undefined])
		expect(new SpecRangeError("FieldOutOfRange", "word", 255n).message).toBe("FieldOutOfRange: word = 0xff")
	})
})

describe("hexBytes", () => {
	it("takes 0x and then only hex digits, exactly as many as its length", () => {
		expect(hexBytes(`0x${"11".repeat(20)}`, 20)).toHaveLength(20)
		expect(hexBytes(`0x0x${"1".repeat(38)}`, 20)).toBeUndefined()
	})
})
