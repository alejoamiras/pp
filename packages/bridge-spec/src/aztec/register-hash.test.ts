/**
 * KEYSTONE (TS leg): the `register` content hash and the public registration secret hash must
 * byte-match the Solidity `PortalFactory` (test/Keystone.t.sol) and the Noir `register_hash_lib`
 * (contracts/bridge/aztec/keystone) for the SAME fixed vectors.
 */
import { encodeFunctionData, hexToBytes, pad, parseAbi, toHex } from "viem"
import { describe, expect, it } from "vitest"
import { sha256ToField } from "../encode"
import { fromWord, REGISTER_SELECTOR, registerContentHash, sanitizeWordBytes, toWord, utf8, wordToNoirString } from "./register-hash"
import { REGISTER_SECRET, registerSecretHash } from "./register-signer"

const TOKEN = "0x00000000000000000000000000000000000e2c20"
const PORTAL = "0x00000000000000000000000000000000009017a1"
const NAME_WORD = "0x005465737420546f6b656e000000000000000000000000000000000000000000"
const SYMBOL_WORD = "0x0054535400000000000000000000000000000000000000000000000000000000"

describe("register keystone", () => {
	it("pins the selector (cast sig)", () => {
		expect(REGISTER_SELECTOR).toBe("0xfbc7d0f1")
	})

	it("encodes names as 0x00 ‖ 31 sanitized bytes", () => {
		expect(toWord(utf8("Test Token"))).toBe(NAME_WORD)
		expect(toWord(utf8("TST"))).toBe(SYMBOL_WORD)
		expect(fromWord(NAME_WORD)).toBe("Test Token")
		expect(wordToNoirString(SYMBOL_WORD)).toHaveLength(31)
	})

	it("sanitizes like the factory: printable ASCII only, `_` elsewhere, 31 bytes max", () => {
		expect(Array.from(sanitizeWordBytes(utf8("AéB\n")))).toEqual([0x41, 0x5f, 0x5f, 0x42, 0x5f]) // é is 2 UTF-8 bytes
		// A lone invalid byte is ONE underscore on chain; a decoded string would have made it three.
		expect(Array.from(sanitizeWordBytes(new Uint8Array([0xff, 0x41])))).toEqual([0x5f, 0x41])
		expect(sanitizeWordBytes(utf8("x".repeat(40)))).toHaveLength(31)
		expect(fromWord(toWord(utf8("Tab\there")))).toBe("Tab_here")
	})

	it("matches the Solidity + Noir register hash for the fixed vector", async () => {
		expect(await registerContentHash(TOKEN, PORTAL, NAME_WORD, SYMBOL_WORD, 18)).toBe(
			"0x008c135ab10d3a0b9e221b83dd074a9051612d8bc8a8f6b2330960ba6e8dbda3",
		)
	})

	it("is the spec's sha256ToField of the call viem encodes for the register signature", async () => {
		const abi = parseAbi(["function register(address,address,bytes32,bytes32,uint8)"])
		const ones = `0x${"ff".repeat(32)}` as const
		for (const [token, portal, nameWord, symbolWord, decimals] of [
			[TOKEN, PORTAL, NAME_WORD, SYMBOL_WORD, 18],
			[`0x${"ff".repeat(20)}`, `0x${"00".repeat(20)}`, ones, ones, 255],
			[`0x${"00".repeat(20)}`, `0x${"ff".repeat(20)}`, pad("0x"), ones, 0],
		] as const) {
			const call = encodeFunctionData({ abi, args: [token, portal, nameWord, symbolWord, decimals] })
			expect(await registerContentHash(token, portal, nameWord, symbolWord, decimals), token).toBe(
				pad(toHex(sha256ToField(hexToBytes(call))), { size: 32 }),
			)
		}
	})

	it("pins the public registration secret hash (compute_secret_hash([0]))", async () => {
		expect(REGISTER_SECRET).toBe(0n)
		expect((await registerSecretHash()).toString()).toBe("0x1f8eff65d91ed781c2e7a28a2ff99b7f7506b7293121b5ffcf3cd339c84d2250")
	})

	it("rejects a non-uint8 decimals before hashing", () => {
		expect(() => registerContentHash(TOKEN, PORTAL, NAME_WORD, SYMBOL_WORD, 256)).toThrow("uint8")
		for (const d of [-1, 1.5, Number.NaN])
			expect(() => registerContentHash(TOKEN, PORTAL, NAME_WORD, SYMBOL_WORD, d), String(d)).toThrow("uint8")
		for (const d of [0, 255]) expect(() => registerContentHash(TOKEN, PORTAL, NAME_WORD, SYMBOL_WORD, d), String(d)).not.toThrow()
	})

	it("keeps exactly 0x20 to 0x7e, reads a full word without a terminator, and takes an 0X prefix", async () => {
		expect(Array.from(sanitizeWordBytes(new Uint8Array([0x1f, 0x20, 0x7e, 0x7f])))).toEqual([0x5f, 0x20, 0x7e, 0x5f])
		const full = "A".repeat(31)
		expect(fromWord(toWord(utf8(full)))).toBe(full)
		const upper = (h: string) => h.replace("0x", "0X")
		expect(await registerContentHash(upper(TOKEN), upper(PORTAL), upper(NAME_WORD), upper(SYMBOL_WORD), 18)).toBe(
			await registerContentHash(TOKEN, PORTAL, NAME_WORD, SYMBOL_WORD, 18),
		)
	})
})
