import { readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { describe, expect, test } from "vitest"
import { classPinsProblem, treeHub, treeTokenClassId } from "./class-pins"
import { parseDeployment, requireSections } from "./schema"

const DIR = resolve(import.meta.dirname, "../deployments")
const FILES = readdirSync(DIR)
	.filter((f) => f.endsWith(".json"))
	.sort()
const read = (name: string) => requireSections(parseDeployment(JSON.parse(readFileSync(join(DIR, name), "utf8"))), ["bridge", "expected"])

/** `name` as if this tree had deployed it: its token class and hub are this tree's. */
async function madeHere(name: string) {
	const d = read(name)
	const expected = { ...d.expected, tokenClassId: (await treeTokenClassId()) as `0x${string}` }
	return { ...d, expected, bridge: { ...d.bridge, hub: (await treeHub(d.bridge)).address.toString() as `0x${string}` } }
}

describe("class pins", () => {
	test("this tree builds none of the committed deployment files", async () => {
		// A target builds only from the tree that deployed it; a deploy from this tree adds its file here.
		const built: string[] = []
		for (const name of FILES) if ((await classPinsProblem(read(name))) === undefined) built.push(name)
		expect(built).toEqual([])
	})

	test.each(FILES)("%s: the refusal names its token class beside this tree's", async (name) => {
		const d = read(name)
		const problem = await classPinsProblem(d)
		expect(problem).toContain(
			`expected.tokenClassId ${d.expected.tokenClassId} is not this tree's LabelledToken class ${await treeTokenClassId()}`,
		)
	})

	test("a file this tree made passes; another hub is refused naming this tree's hub class, the derived hub and the file's", async () => {
		const d = await madeHere("testnet-own-g2.json")
		expect(await classPinsProblem(d)).toBeUndefined()
		const hub = await treeHub(d.bridge)
		const other = `0x${"1".repeat(64)}` as const
		expect(await classPinsProblem({ ...d, bridge: { ...d.bridge, hub: other } })).toBe(
			`bridge.hub ${other} is not the hub of this tree's TokenBridgeHub class ${hub.currentContractClassId.toString()} for bridge.factory, bridge.registry and that token class, which is ${hub.address.toString()}; build the target from the commit that deployed it`,
		)
		expect(await classPinsProblem({ ...d, bridge: { ...d.bridge, factory: "0x2000000000000000000000000000000000000001" } })).toMatch(
			/^bridge\.hub .* is not the hub of this tree's/,
		)
		const outside = `0x${"f".repeat(64)}` as const
		expect(await classPinsProblem({ ...d, bridge: { ...d.bridge, registry: outside } })).toMatch(
			/^the hub pins derive no hub: .*field modulus/,
		)
	})
})
