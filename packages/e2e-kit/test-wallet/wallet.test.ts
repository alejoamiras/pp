import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { deriveMasterNullifierHidingSecretKey } from "@aztec-labs/stdlib/keys"
import { deriveNuloAccountKeys } from "@nulo-sh/wallet-crypto"
import { describe, expect, it, vi } from "vitest"
import type { BridgeKeys } from "./seal-validity"
import { TestWallet } from "./wallet"

describe("TestWallet.importSeed", () => {
	it("keeps an nhkM for a dedicated seed's account only", async () => {
		const wallet = new TestWallet(...([{}, {}, {}, {}] as unknown as ConstructorParameters<typeof TestWallet>))
		const addresses = [await AztecAddress.random(), await AztecAddress.random()]
		vi.spyOn(wallet, "createSchnorrAccount").mockImplementation(async () => ({ address: addresses.shift()! }) as never)
		const secret = `0x${"07".repeat(32)}` as const
		const plain = await wallet.importSeed({ secret, salt: "1" })
		const dedicated = await wallet.importSeed({ secret, salt: "2", dedicated: true })
		const keys = (wallet as unknown as { bridgeKeys: BridgeKeys }).bridgeKeys
		expect(keys.nhkOf(plain.toString())).toBeUndefined()
		const { secretKey } = await deriveNuloAccountKeys(Fr.fromHexString(secret))
		expect(keys.nhkOf(dedicated.toString())?.equals(deriveMasterNullifierHidingSecretKey(secretKey))).toBe(true)
	})
})

describe("TestWallet's seals", () => {
	it("are full-profile methods: a plain wallet refuses each call", () => {
		const wallet = new TestWallet(...([{}, {}, {}, {}] as unknown as ConstructorParameters<typeof TestWallet>))
		expect(wallet.profile).toBe("plain")
		expect(() => wallet.sealValidityRequest("{}", "0x01")).toThrow("Unsupported wallet method: sealValidityRequest")
		expect(() => wallet.sealSpendRequest("{}", "0x01")).toThrow("Unsupported wallet method: sealSpendRequest")
	})
})
