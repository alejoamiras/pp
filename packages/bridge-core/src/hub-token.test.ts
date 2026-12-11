/**
 * KEYSTONE (TS leg): the hub-derived token instance must equal the hub's in-circuit `derive_token`
 * (contracts/bridge/aztec/token_bridge_hub/src/test/keystone.nr) for the fixed vectors. The class id
 * is the committed LabelledToken's — the same pin as noir-artifact-classids.test.ts. The vectors are
 * the token's `bench/handoff.json` cases.
 */
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { describe, expect, it } from "vitest"
import { labelledTokenArtifact } from "./artifacts"
import { deriveHubTokenInstance, hubTokenConstructor, hubTokenConstructorArgs, hubTokenInstance, hubTokenSalt } from "./hub-token"

const HUB = AztecAddress.fromBigIntUnsafe(0x1234000000000000000000000000000000000000000000000000000000000abcn)
const ERC20 = "0x00000000000000000000000000000000000e2c20"
const TOKEN_CLASS_ID = "0x033453641d5f56e24104adb7f4fd4202434b5c4936c6550e2664088962e42363"
const WORDS = {
	nameWord: "0x005465737420546f6b656e000000000000000000000000000000000000000000",
	symbolWord: "0x0054535400000000000000000000000000000000000000000000000000000000",
	decimals: 18,
}
const REGISTRY = AztecAddress.fromBigIntUnsafe(0x7e57n)

describe("hub token keystone", () => {
	it("salts with the ERC-20 address", () => {
		expect(hubTokenSalt(ERC20).toString()).toBe("0x00000000000000000000000000000000000000000000000000000000000e2c20")
		// BigInt would take each of these: the leading space, the 21st byte.
		for (const bad of ["0x12", ` ${ERC20}`, `${ERC20}0`])
			expect(() => hubTokenSalt(bad), bad).toThrow("erc20 must be a 20-byte hex address")
	})

	it.each([
		["no registry", AztecAddress.ZERO, "0x2643cd5d31c8f65d8c3ce8122342d72d19afd871dbd2107e2150557409b1c9c5"],
		["a registry", REGISTRY, "0x121f1f1e65518912f34196d6f479814afbe556a5ea3fdc71cc1d568d4b2ff4ca"],
	])("matches the hub's in-circuit derivation with %s", async (_, registry, address) => {
		const inst = await deriveHubTokenInstance(HUB, ERC20, WORDS, TOKEN_CLASS_ID, registry)
		expect(inst.currentContractClassId.toString()).toBe(TOKEN_CLASS_ID)
		expect(inst.deployer.equals(HUB)).toBe(true)
		expect(inst.address.toString()).toBe(address)
	})

	it("refuses a hub whose token class is not the committed one", async () => {
		await expect(deriveHubTokenInstance(HUB, ERC20, WORDS, `0x${"1".repeat(64)}`, AztecAddress.ZERO)).rejects.toThrow(
			"hub token class mismatch",
		)
	})

	it("derives under the class id it is given, whatever class this tree builds", async () => {
		// The hub's in-circuit derivation with a registry under one fixed class, whether or not the committed class has moved since.
		const [classId, address] = [
			"0x05748f19b63af99f0ba01d61a466df205cd89dcf87370464ca75bfd4dcfd3023",
			"0x1488956a13adfa68f4b137ffdcc08343b4df8d962e50c9382ce938ea89838d8c",
		]
		const at = (tokenClassId: string) =>
			hubTokenInstance(hubTokenConstructor(labelledTokenArtifact), {
				hub: HUB,
				erc20: ERC20,
				words: WORDS,
				tokenClassId,
				registry: REGISTRY,
			})
		expect((await at(classId)).address.toString()).toBe(address)
		const other = await at(`0x${"1".repeat(64)}`)
		expect(other.originalContractClassId.toString()).toBe(`0x${"1".repeat(64)}`)
		expect(other.address.toString()).not.toBe(address)
	})

	it("refuses a word wider than 31 bytes, whose first byte the constructor string would drop", async () => {
		const ctor = hubTokenConstructor(labelledTokenArtifact)
		for (const key of ["nameWord", "symbolWord"] as const) {
			const words = { ...WORDS, [key]: `0x01${WORDS[key].slice(4)}` }
			await expect(
				hubTokenInstance(ctor, { hub: HUB, erc20: ERC20, words, tokenClassId: TOKEN_CLASS_ID, registry: REGISTRY }),
			).rejects.toThrow(`${key} must be 0x00 followed by 31 bytes`)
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
