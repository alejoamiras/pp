import { toFunctionSelector } from "viem"
import { describe, expect, it } from "vitest"
import { REGISTER_SIGNER_SELECTOR, registerSignerLeaf, registerSignerPreimage } from "./register-signer"

const CORE = { teeRegistry: `0x${"11".repeat(20)}`, chainId: 1n, teeL2Recipient: `0x${"00".repeat(31)}22`, rollupVersion: 1n } as const
const KEY = new Uint8Array(64).fill(7)

describe("register_signer", () => {
	it("pins the selector (cast sig)", () => {
		expect(REGISTER_SIGNER_SELECTOR).toBe(toFunctionSelector("register_signer(bytes32,bytes32)"))
	})

	it("refuses a key that is not 64 bytes and actor values Aztec's actors cannot hold", async () => {
		expect(() => registerSignerPreimage(KEY.subarray(1))).toThrow(RangeError)
		const over = BigInt(Number.MAX_SAFE_INTEGER) + 1n
		await expect(registerSignerLeaf({ ...CORE, chainId: over }, KEY, 0n)).rejects.toThrow(RangeError)
		await expect(registerSignerLeaf({ ...CORE, rollupVersion: over }, KEY, 0n)).rejects.toThrow(RangeError)
		await expect(registerSignerLeaf({ ...CORE, rollupVersion: -1n }, KEY, 0n)).rejects.toThrow(RangeError)
		await expect(registerSignerLeaf({ ...CORE, chainId: 0n }, KEY, 0n)).rejects.toThrow(RangeError)
	})

	it("reads the registry's address in any case, as the link does", async () => {
		const mixed = { ...CORE, teeRegistry: "0xaBcDef0000000000000000000000000000000001" } as const
		expect(await registerSignerLeaf(mixed, KEY, 3n)).toEqual(
			await registerSignerLeaf({ ...mixed, teeRegistry: "0xabcdef0000000000000000000000000000000001" }, KEY, 3n),
		)
	})
})
