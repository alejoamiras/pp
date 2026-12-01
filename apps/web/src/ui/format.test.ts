import { describe, expect, it } from "vitest"
import { formatAmount, labelHex, shortHex } from "./format"

/** `text` in base units of a token of `decimals`. */
const units = (text: string, decimals: number) => {
	const [whole, fraction = ""] = text.split(".")
	return BigInt(whole + fraction.padEnd(decimals, "0").slice(0, decimals))
}

describe("formatAmount, the list rule", () => {
	it.each([
		["zero", "0", 6, "0"],
		["a whole amount drops its zeros", "2", 6, "2"],
		["one whole digit keeps three decimals, cut", "1.23456", 6, "1.234"],
		["two whole digits keep two", "12.3456", 6, "12.34"],
		["four whole digits keep two, grouped", "1234.5678", 6, "1,234.56"],
		["trailing zeros go", "1.5", 6, "1.5"],
		["never rounds up", "9.99999", 6, "9.999"],
		["five whole digits cut decimals to fit the row", "12345.67", 6, "12,345.6"],
		["six whole digits fit with no decimals", "123456.78", 6, "123,456"],
		["a whole part too wide reads in M", "1234567.89", 6, "1.23M"],
		["B, with two cut digits", "12345678901", 6, "12.34B"],
		["just under a thousand trillion", "999999999999999", 6, "999.99T"],
		["from a thousand trillion on", "1000000000000000", 6, ">999T"],
		["below 1, four significant digits", "0.012345", 6, "0.01234"],
		["below 1, trailing zeros go", "0.5", 6, "0.5"],
		["the token's full decimals", "0.000001", 6, "0.000001"],
		["2 decimals: the smallest unit, never <", "0.01", 2, "0.01"],
		["18 decimals, four significant digits cut to the row", "0.00001234", 18, "0.000012"],
		["18 decimals, dust", "0.000000000000000001", 18, "<0.000001"],
		["0 decimals", "1234567", 0, "1.23M"],
	])("%s: %s at %i decimals reads %s", (_, text, decimals, shown) => {
		expect(formatAmount(units(text, decimals), decimals)).toBe(shown)
	})
})

describe("labelHex and shortHex", () => {
	it("spell a label at full width, then shorten it", () => {
		const hex = labelHex(0x2f9cn)
		expect(hex).toBe(`0x${"0".repeat(60)}2f9c`)
		expect(shortHex(hex)).toBe("0x0000…2f9c")
		expect(shortHex("0x2f9c")).toBe("0x2f9c")
	})
})
