/**
 * KEYSTONE (TS leg): the hub-derived token instance must equal the hub's in-circuit `derive_token`
 * (contracts/bridge/aztec/token_bridge_hub/src/test/keystone.nr) for the fixed vectors. The class id
 * is the committed LabelledToken's — the same pin as noir-artifact-classids.test.ts. The vectors are
 * the token's `bench/handoff.json` cases.
 */
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { describe, expect, it } from "vitest"
import { hubTokenConstructor, hubTokenInstance } from "@pp/bridge-spec/aztec"
import { labelledTokenArtifact } from "./artifacts"
import { deriveHubTokenInstance } from "./hub-token"

const HUB = AztecAddress.fromBigIntUnsafe(0x1234000000000000000000000000000000000000000000000000000000000abcn)
const ERC20 = "0x00000000000000000000000000000000000e2c20"
const TOKEN_CLASS_ID = "0x29f731976ac84657ad742379bb08d0e961cc1a44aebfe7cb85eb754ad79a75c2"
const WORDS = {
	nameWord: "0x005465737420546f6b656e000000000000000000000000000000000000000000",
	symbolWord: "0x0054535400000000000000000000000000000000000000000000000000000000",
	decimals: 18,
}
const REGISTRY = AztecAddress.fromBigIntUnsafe(0x7e57n)

describe("hub token keystone", () => {
	it.each([
		["no registry", AztecAddress.ZERO, "0x239950e27fcd322569700c28e30e3f2fc2b6ffc50174c0908ad0c90c5dc9b9b4"],
		["a registry", REGISTRY, "0x1161d1a99bbec3d29530d314dc74929983fa8029c7f337583b871d47d97a2e77"],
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
})
