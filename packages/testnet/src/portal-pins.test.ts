import { readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { describe, expect, test } from "vitest"
import { portalPinsProblem } from "./portal-pins"
import { parseDeployment, requireSections } from "./schema"

const DIR = resolve(import.meta.dirname, "../deployments")
const FILES = readdirSync(DIR)
	.filter((f) => f.endsWith(".json"))
	.sort()
const read = (name: string) => requireSections(parseDeployment(JSON.parse(readFileSync(join(DIR, name), "utf8"))), ["pool", "bridge"])

describe("portal pins", () => {
	test("every committed deployment file is checked", () => {
		expect(FILES).toEqual(["testnet-own-g2.json", "testnet-own.json", "testnet-pool1-g2.json", "testnet-pool1.json"])
	})

	test.each(FILES)("%s: its portal is its factory's clone for its asset", (name) => {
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
