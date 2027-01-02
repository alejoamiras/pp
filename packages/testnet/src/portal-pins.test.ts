import { describe, expect, test } from "vitest"
import { portalPinsProblem } from "./portal-pins"
import { requireSections } from "./schema"
import { committedDeployments } from "./test-support"

const FILES = committedDeployments()
const read = (name: string) => requireSections(FILES.get(name), ["pool", "bridge"])
// A file without a bridge awaits its deploy; class-pins.test.ts pins its token class.
const DEPLOYED = [...FILES].filter(([, d]) => d.bridge !== undefined).map(([f]) => f)

describe("portal pins", () => {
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

	test.each(DEPLOYED)("%s: its portal is its factory's clone for its asset", (name) => {
		expect(portalPinsProblem(read(name))).toBeUndefined()
	})

	test("a portal from another factory or for another asset is refused", () => {
		const d = read("earlier/testnet-own.json")
		const other = read("earlier/testnet-own-g2.json")
		expect(other.bridge.factory.toLowerCase()).not.toBe(d.bridge.factory.toLowerCase())
		for (const edit of [
			{ bridge: { ...d.bridge, portal: other.bridge.portal } },
			{ bridge: { ...d.bridge, factory: other.bridge.factory } },
			{ pool: { ...d.pool, asset: d.bridge.factory } },
		])
			expect(portalPinsProblem({ ...d, ...edit })).toMatch(/is not the clone bridge\.factory creates for pool\.asset/)
	})
})
