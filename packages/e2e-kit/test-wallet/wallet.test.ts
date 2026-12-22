import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { deriveMasterNullifierHidingSecretKey } from "@aztec-labs/stdlib/keys"
import { deriveNuloAccountKeys } from "@nulo-sh/wallet-crypto"
import { readRootRecord } from "@pp/label-paths"
import { describe, expect, it, vi } from "vitest"
import type { SpendSetup } from "./seal-spend"
import type { BridgeKeys } from "./seal-validity"
import { TestWallet } from "./wallet"

vi.mock("@pp/label-paths", async (actual) => ({ ...(await actual<object>()), readRootRecord: vi.fn(async () => ({})) }))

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

describe("TestWallet's spend setup", () => {
	it("reads the ASP root record from the manifest's registry, through the wallet's node", async () => {
		const wallet = new TestWallet(...([{}, {}, {}, {}] as unknown as ConstructorParameters<typeof TestWallet>))
		const bridge = { hub: "0x0a", token: "0x0b", portal: "0x0c", registry: "0x0d" }
		const spend = { manifest: { bridge }, policy: false, l1: () => ({}) }
		Object.assign(wallet, { teePin: {}, spend, nodeUrl: "http://127.0.0.1:8080" })
		const setup = (wallet as unknown as { spendSetup(): SpendSetup | null }).spendSetup()
		await setup?.rootRecord("0x01")
		expect(readRootRecord).toHaveBeenCalledWith({ aztecNode: "http://127.0.0.1:8080", registry: "0x0d", at: "0x01" })
	})
})
