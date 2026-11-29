import { describe, expect, test } from "vitest"
import {
	BN254_P,
	isAztecPoint,
	parseAmount,
	parseAztecAddress,
	parseBalanceRow,
	parseLabel,
	parseOrigin,
	parsePayee,
	parseU128,
} from "./parse"
import type { AztecAddress } from "./stack-types"

const PORTAL = "0x9047a1000000000000000000000000000000b1d9"
const hex64 = (n: bigint) => `0x${n.toString(16).padStart(64, "0")}`
/** EIP-55's own test vectors. */
const MIXED = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"
const DIGITS_AND_CAPS = "0x52908400098527886E0F7030069857D2E4169EE7"

const payee = (v: unknown, portal: `0x${string}` = PORTAL) => {
	const r = parsePayee(v, portal)
	return r.ok ? "ok" : r.reason
}

describe("input parsers", () => {
	test("an Aztec address is 32-byte hex below the field modulus, returned lower-cased", () => {
		const upper = `0x1C4F${"0".repeat(56)}E9B2`
		expect(parseAztecAddress(upper)).toBe(upper.toLowerCase())
		expect(parseAztecAddress({ toString: () => hex64(5n) })).toBe(hex64(5n))
		for (const bad of [hex64(BN254_P), `0x${"1".repeat(63)}`, "1c4f", "", null, 7, { toString: () => 1 }]) {
			expect(parseAztecAddress(bad), String(bad)).toBeNull()
		}
		for (const bad of [`0x0${"1".repeat(64)}`, `a${hex64(5n)}`]) expect(parseAztecAddress(bad), bad).toBeNull()
	})

	test("a payee passes only in its exact EIP-55 spelling, and never as zero or the portal", () => {
		expect([payee(MIXED), payee(DIGITS_AND_CAPS)]).toEqual(["ok", "ok"])
		expect(payee(MIXED.toLowerCase())).toBe("checksum")
		expect(payee(MIXED.replace("aAeb", "aaeb"))).toBe("checksum")
		expect(payee("0x0000000000000000000000000000000000000000")).toBe("zero")
		expect(payee(MIXED, MIXED.toLowerCase() as `0x${string}`)).toBe("portal")
		expect([payee("0x1234"), payee(`${MIXED}0`), payee(`x${MIXED}`)]).toEqual(["format", "format", "format"])
	})

	test("a label is a field element and an origin is 0 or 1", () => {
		expect(parseLabel(BN254_P - 1n)).toBe(BN254_P - 1n)
		expect(parseLabel(hex64(42n))).toBe(42n)
		expect(parseLabel(BN254_P)).toBeNull()
		expect(parseLabel(-1n)).toBeNull()
		expect(parseLabel("0x")).toBeNull()
		expect([parseOrigin(0), parseOrigin(1n), parseOrigin(2), parseOrigin("1"), parseOrigin(0n)]).toEqual([0, 1, null, null, 0])
		expect([parseLabel(0n), parseLabel(5), parseLabel("x1")]).toEqual([0n, null, null])
		const row = (...r: unknown[]) => parseBalanceRow(r)
		const one = { label: 1n, origin: 0, balance: 5n }
		expect([row(1n, 0, 5n), row("x", 0, 5n), row(1n, 2, 5n), row(1n, 0, -1n)]).toEqual([one, null, null, null])
	})

	test("a view's u128 is a safe integer or a bigint below 2^128; a recipient must be a curve point's x", () => {
		expect([0n, 7, -1n, 1n << 128n, 2 ** 60, 1.5].map(parseU128)).toEqual([0n, 7n, null, null, null, null])
		expect([1n, 2n, 3n, 5n].map((x) => isAztecPoint(hex64(x) as AztecAddress))).toEqual([true, true, false, true])
	})

	test("a typed amount is plain decimal with at most the token's decimals", () => {
		expect([parseAmount("70", 6), parseAmount(" 0.5 ", 6), parseAmount("1.", 6), parseAmount("0", 6)]).toEqual([
			70_000_000n,
			500_000n,
			1_000_000n,
			0n,
		])
		expect(parseAmount("0.000001", 6)).toBe(1n)
		for (const bad of ["1.0000001", "-1", "1e6", "1,000", ".5", ""]) expect(parseAmount(bad, 6), bad).toBeNull()
	})
})
