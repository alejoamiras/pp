import { readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { describe, expect, test } from "vitest"
import { portalPinsProblem } from "./portal-pins"
import { parseDeployment, requireSections } from "./schema"

const DIR = resolve(import.meta.dirname, "../deployments")
const FILES = readdirSync(DIR)
	.filter((f) => f.endsWith(".json"))
	.sort()
const parse = (name: string) => parseDeployment(JSON.parse(readFileSync(join(DIR, name), "utf8")))
const read = (name: string) => requireSections(parse(name), ["pool", "bridge"])
// A file without a bridge awaits its deploy; class-pins.test.ts pins its token class.
const DEPLOYED = FILES.filter((f) => parse(f).bridge !== undefined)

describe("portal pins", () => {
	test("every deployed file is checked", () => {
		expect(DEPLOYED).toEqual([
			"testnet-own-g2.json",
			"testnet-own-g3.json",
			"testnet-own-g4.json",
			"testnet-own-g5.json",
			"testnet-own-g6.json",
			"testnet-own-g7.json",
			"testnet-own-g8.json",
			"testnet-own.json",
			"testnet-pool1-g2.json",
			"testnet-pool1-g3.json",
			"testnet-pool1-g4.json",
			"testnet-pool1-g5.json",
			"testnet-pool1-g6.json",
			"testnet-pool1-g7.json",
			"testnet-pool1.json",
		])
	})

	test.each(DEPLOYED)("%s: its portal is its factory's clone for its asset", (name) => {
		expect(portalPinsProblem(read(name))).toBeUndefined()
	})

	test("a portal from another factory or for another asset is refused", () => {
		const d = read("testnet-own.json")
		const other = read("testnet-own-g2.json")
		expect(other.bridge.factory.toLowerCase()).not.toBe(d.bridge.factory.toLowerCase())
		for (const edit of [
			{ bridge: { ...d.bridge, portal: other.bridge.portal } },
			{ bridge: { ...d.bridge, factory: other.bridge.factory } },
			{ pool: { ...d.pool, asset: d.bridge.factory } },
		])
			expect(portalPinsProblem({ ...d, ...edit })).toMatch(/is not the clone bridge\.factory creates for pool\.asset/)
	})
})
