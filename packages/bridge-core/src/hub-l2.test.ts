import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { deriveStorageSlotInMap } from "@aztec-labs/stdlib/hash"
import { describe, expect, it } from "vitest"
import { tokenBridgeHubArtifact } from "./artifacts"
import { hubBindingAt, hubPortalAt, hubTokenFor, hubTokenOfSlot } from "./hub-l2"

const ERC20 = "0x00000000000000000000000000000000000e2c20"
const L2_TOKEN = `0x${"11".repeat(32)}`

describe("hub binding from public storage", () => {
	const HUB = `0x00${"33".repeat(31)}`

	function fakeNode(answer: Fr) {
		const reads: Array<[string, string]> = []
		return {
			reads,
			getPublicStorageAt: async (_block: "latest", contract: { toString(): string }, slot: Fr) => {
				reads.push([contract.toString(), slot.toString()])
				return answer
			},
		}
	}

	it("reads the token_of entry at the slot the map derives for the ERC-20, on the hub", async () => {
		const node = fakeNode(Fr.fromString(L2_TOKEN))
		expect(await hubBindingAt(node, HUB, ERC20)).toBe(L2_TOKEN)
		const expected = (await deriveStorageSlotInMap(hubTokenOfSlot(), EthAddress.fromString(ERC20))).toString()
		expect(node.reads).toEqual([[AztecAddress.fromStringUnsafe(HUB).toString(), expected]])
	})

	it("an unwritten slot reads as zero, which is no binding", async () => {
		expect(await hubBindingAt(fakeNode(Fr.ZERO), HUB, ERC20)).toBeUndefined()
	})

	it("reads the portal_of entry for the token on the hub; zero is none, and a word wider than an address stays whole", async () => {
		const portal = "0x00000000000000000000000000000000000a11ce"
		const node = fakeNode(Fr.fromHexString(portal))
		expect(await hubPortalAt(node, HUB, L2_TOKEN)).toBe(portal)
		const slot = await deriveStorageSlotInMap(
			tokenBridgeHubArtifact.storageLayout.portal_of!.slot,
			AztecAddress.fromStringUnsafe(L2_TOKEN),
		)
		expect(node.reads).toEqual([[AztecAddress.fromStringUnsafe(HUB).toString(), slot.toString()]])
		expect(await hubPortalAt(fakeNode(Fr.ZERO), HUB, L2_TOKEN)).toBeUndefined()
		const wide = Fr.fromHexString(`0x01${"00".repeat(11)}${portal.slice(2)}`)
		expect(await hubPortalAt(fakeNode(wide), HUB, L2_TOKEN)).toBe(wide.toString())
	})
})

describe("hub binding from a simulation", () => {
	const hubAnswering = (answer: unknown) =>
		({ methods: { token_for: () => ({ simulate: async () => answer }) } }) as unknown as Parameters<typeof hubTokenFor>[0]
	const FROM = `0x${"22".repeat(32)}`

	it("reads the binding whether the simulation wraps it in `result` or not, and zero as no binding", async () => {
		expect(await hubTokenFor(hubAnswering({ result: Fr.fromString(L2_TOKEN) }), ERC20, FROM)).toBe(L2_TOKEN)
		expect(await hubTokenFor(hubAnswering(Fr.fromString(L2_TOKEN)), ERC20, FROM)).toBe(L2_TOKEN)
		expect(await hubTokenFor(hubAnswering({ result: Fr.ZERO }), ERC20, FROM)).toBeUndefined()
	})
})
