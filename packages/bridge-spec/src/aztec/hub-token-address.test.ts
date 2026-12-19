import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { describe, expect, it } from "vitest"
import { hubTokenConstructorArgs, hubTokenSalt } from "./hub-token-address"

const HUB = AztecAddress.fromBigIntUnsafe(0x1234000000000000000000000000000000000000000000000000000000000abcn)
const ERC20 = "0x00000000000000000000000000000000000e2c20"
const WORDS = {
	nameWord: "0x005465737420546f6b656e000000000000000000000000000000000000000000",
	symbolWord: "0x0054535400000000000000000000000000000000000000000000000000000000",
	decimals: 18,
}
const REGISTRY = AztecAddress.fromBigIntUnsafe(0x7e57n)

describe("hub token inputs", () => {
	it("salts with the ERC-20 address", () => {
		expect(hubTokenSalt(ERC20).toString()).toBe("0x00000000000000000000000000000000000000000000000000000000000e2c20")
		// BigInt would take each of these: the leading space, the 21st byte.
		for (const bad of ["0x12", ` ${ERC20}`, `${ERC20}0`])
			expect(() => hubTokenSalt(bad), bad).toThrow("erc20 must be a 20-byte hex address")
	})

	it("refuses a word wider than 31 bytes, whose first byte the constructor string would drop", () => {
		for (const key of ["nameWord", "symbolWord"] as const) {
			const words = { ...WORDS, [key]: `0x01${WORDS[key].slice(4)}` }
			expect(() => hubTokenConstructorArgs(HUB, words, REGISTRY), key).toThrow(`${key} must be 0x00 followed by 31 bytes`)
		}
	})

	it("takes decimals 0 through 255 and refuses any other value", () => {
		for (const decimals of [0, 255]) expect(hubTokenConstructorArgs(HUB, { ...WORDS, decimals }, REGISTRY)[2]).toBe(decimals)
		for (const decimals of [-1, 256, 1.5, Number.NaN])
			expect(() => hubTokenConstructorArgs(HUB, { ...WORDS, decimals }, REGISTRY), String(decimals)).toThrow(
				"decimals must be a uint8",
			)
	})
})
