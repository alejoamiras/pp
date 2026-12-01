import type { Hex } from "viem"
import { expect, it, vi } from "vitest"
import { deriveClaimKey } from "./claim"

/** Every array hexBytes decodes, and every key material hkdf receives, as the claim module passes them. */
const seen = vi.hoisted(() => ({ decoded: [] as Uint8Array[], ikm: [] as Uint8Array[] }))
vi.mock("./fields", async (importOriginal) => {
	const m = await importOriginal<typeof import("./fields")>()
	return {
		...m,
		hexBytes: (hex: string, bytes: number) => {
			const out = m.hexBytes(hex, bytes)
			if (out) seen.decoded.push(out)
			return out
		},
	}
})
vi.mock("@noble/hashes/hkdf", async (importOriginal) => {
	const m = await importOriginal<typeof import("@noble/hashes/hkdf")>()
	return {
		...m,
		hkdf: (...a: Parameters<typeof m.hkdf>) => {
			seen.ikm.push(a[1] as Uint8Array)
			return m.hkdf(...a)
		},
	}
})

// anvil's well-known key #0 signing "pp.bridge spec test", as in claim.test.ts.
const ADDRESS: Hex = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
const SIGNATURE: Hex =
	"0x712edcdd09524fe4ce0ac3fba02426730abfc32218b1a82bfedec950605c6f561ec3d62cf1cf16043763d27df05f829ec637eedc121b3fe277891934b6509fcc1b"

it("wipes its copies of the signature and of r once the claim key is derived", () => {
	expect(deriveClaimKey(SIGNATURE, ADDRESS)).toHaveLength(32)
	const signature = seen.decoded.find((b) => b.length === 65)
	expect([signature?.every((b) => b === 0), seen.ikm.length, seen.ikm[0]?.every((b) => b === 0)]).toEqual([true, 1, true])
})
