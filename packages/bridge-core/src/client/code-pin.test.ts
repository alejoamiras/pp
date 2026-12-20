import { bytesToHex, keccak256 } from "viem"
import { describe, expect, it } from "vitest"
import { type ExpectedCode, immutablesOf, zeroImmutables } from "./code-pin"

// 108 bytes of code that reads immutable A at 4 and at 40, and B at 76; `filler` everywhere else.
const word = (b: number) => new Uint8Array(32).fill(b)
function code(a: number, b: number, aAgain = a, filler = 0xee): Uint8Array {
	const c = new Uint8Array(4 + 32 + 4 + 32 + 4 + 32).fill(filler)
	c.set(word(a), 4)
	c.set(word(aAgain), 40)
	c.set(word(b), 76)
	return c
}
const immutables = {
	A: [
		[4, 32],
		[40, 32],
	],
	B: [[76, 32]],
} satisfies ExpectedCode["immutables"]
const expected: ExpectedCode = { length: 108, zeroedHash: keccak256(zeroImmutables(code(0, 0), immutables)), immutables }

describe("immutablesOf", () => {
	it("reads each immutable's word from code that is the expected code once zeroed", () => {
		expect(immutablesOf(bytesToHex(code(1, 2)), expected)).toEqual({ A: bytesToHex(word(1)), B: bytesToHex(word(2)) })
	})

	it("refuses code of another length, another byte outside the immutables, or two reads of one immutable that disagree", () => {
		expect(immutablesOf(bytesToHex(new Uint8Array([...code(1, 2), 0])), expected)).toBeUndefined()
		expect(immutablesOf(bytesToHex(code(1, 2).subarray(1)), expected)).toBeUndefined()
		expect(immutablesOf("0x", expected)).toBeUndefined()
		expect(immutablesOf(bytesToHex(code(1, 2, 1, 0xef)), expected)).toBeUndefined()
		expect(immutablesOf(bytesToHex(code(1, 2, 3)), expected)).toBeUndefined()
	})
})
