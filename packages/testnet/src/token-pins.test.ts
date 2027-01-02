import { describe, expect, test } from "vitest"
import { requireSections } from "./schema"
import { tokenPinsProblem } from "./token-pins"
import { committedDeployments } from "./test-support"

const FILES = committedDeployments()
const read = (name: string) => requireSections(FILES.get(name), ["pool", "bridge", "expected"])
// A file without a bridge awaits its deploy; class-pins.test.ts pins its token class.
const DEPLOYED = [...FILES].filter(([, d]) => d.bridge !== undefined).map(([f]) => f)

describe("token pins", () => {
	test("every deployed file is checked", () => {
		expect(DEPLOYED).toEqual([
			"earlier/testnet-own-g2.json",
			"earlier/testnet-own-g3.json",
			"earlier/testnet-own-g4.json",
			"earlier/testnet-own-g5.json",
			"earlier/testnet-own-g6.json",
			"earlier/testnet-own-g7.json",
			"earlier/testnet-own-g8.json",
			"earlier/testnet-own.json",
			"earlier/testnet-pool1-g2.json",
			"earlier/testnet-pool1-g3.json",
			"earlier/testnet-pool1-g4.json",
			"earlier/testnet-pool1-g5.json",
			"earlier/testnet-pool1-g6.json",
			"earlier/testnet-pool1-g7.json",
			"earlier/testnet-pool1.json",
		])
	})

	test.each(DEPLOYED)("%s: its decimals, words and token class derive its bridge.token", async (name) => {
		expect(await tokenPinsProblem(read(name))).toBeUndefined()
	})

	test("a decimals, word or class the token was not made with derives another token", async () => {
		const d = read("earlier/testnet-own.json")
		const other = `0x00${"41".repeat(3)}${"00".repeat(28)}` as const
		for (const edit of [
			{ bridge: { ...d.bridge, decimals: 18 } },
			{ bridge: { ...d.bridge, nameWord: other } },
			{ bridge: { ...d.bridge, symbolWord: other } },
			{ expected: { ...d.expected, tokenClassId: `0x${"1".repeat(64)}` as const } },
		])
			expect(await tokenPinsProblem({ ...d, ...edit })).toMatch(/is not the hub's token/)
	})

	test("a pin the hub could not take, or an address outside the field, is a problem rather than a throw", async () => {
		const d = read("earlier/testnet-own.json")
		const wide = `0x01${d.bridge.nameWord.slice(4)}` as const
		const outside = `0x${"f".repeat(64)}` as const
		for (const bridge of [
			{ ...d.bridge, nameWord: wide },
			{ ...d.bridge, hub: outside },
			{ ...d.bridge, registry: outside },
		])
			expect(await tokenPinsProblem({ ...d, bridge })).toMatch(/^the token pins derive no token: /)
	})
})
