import { readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { describe, expect, test } from "vitest"
import { hubInstance, NO_HUB_TEE } from "@pp/bridge-spec/aztec/hub-address"
import { tokenBridgeHubArtifact } from "@pp/bridge-core/artifacts"
import { classPinsProblem, hubTeeOf, treeHub, treeTokenClassId } from "./class-pins"
import { parseDeployment, requireSections } from "./schema"

const DIR = resolve(import.meta.dirname, "../deployments")
const FILES = readdirSync(DIR)
	.filter((f) => f.endsWith(".json"))
	.sort()
const parse = (name: string) => parseDeployment(JSON.parse(readFileSync(join(DIR, name), "utf8")))
const read = (name: string) => requireSections(parse(name), ["bridge", "expected"])
// A file without a bridge awaits its deploy, whose candidate becomes that section.
const AWAITING = FILES.filter((f) => parse(f).bridge === undefined)

/** `name` as if this tree had deployed it: its token class and hub are this tree's. */
async function madeHere(name: string) {
	const d = read(name)
	const expected = { ...d.expected, tokenClassId: (await treeTokenClassId()) as `0x${string}` }
	return { ...d, expected, bridge: { ...d.bridge, hub: (await treeHub(d.bridge)).address.toString() as `0x${string}` } }
}

describe("class pins", () => {
	test("this tree builds exactly the deployed files its bridge contracts made", async () => {
		// Only a tree whose bridge contracts made a file builds it; a deploy from this tree adds its file here.
		const built: string[] = []
		for (const name of FILES.filter((f) => !AWAITING.includes(f)))
			if ((await classPinsProblem(read(name))) === undefined) built.push(name)
		expect(built).toEqual([])
	})

	test("a file awaiting its deploy pins the token class this tree builds", async () => {
		expect(AWAITING).toEqual([])
		for (const name of AWAITING) expect(BigInt(parse(name).expected?.tokenClassId ?? 0), name).toBe(BigInt(await treeTokenClassId()))
	})

	test("a file this tree made passes; another hub, factory or registry is refused naming this tree's hub class, the derived hub and the file's", async () => {
		const d = await madeHere("testnet-own-g2.json")
		expect(await classPinsProblem(d)).toBeUndefined()
		const hub = await treeHub(d.bridge)
		const other = `0x${"1".repeat(64)}` as const
		expect(await classPinsProblem({ ...d, bridge: { ...d.bridge, hub: other } })).toBe(
			`bridge.hub ${other} is not the hub of this tree's TokenBridgeHub class ${hub.currentContractClassId.toString()} for bridge.factory, bridge.registry, the bridge's TEE pin and that token class, which is ${hub.address.toString()}; build it from a commit whose bridge contracts made it`,
		)
		for (const edit of [{ factory: "0x2000000000000000000000000000000000000001" as const }, { registry: other }])
			expect(await classPinsProblem({ ...d, bridge: { ...d.bridge, ...edit } }), Object.keys(edit)[0]).toMatch(
				/^bridge\.hub .* is not the hub of this tree's/,
			)
		const outside = `0x${"f".repeat(64)}` as const
		expect(await classPinsProblem({ ...d, bridge: { ...d.bridge, registry: outside } })).toMatch(
			/^the hub pins derive no hub: .*field modulus/,
		)
	})

	// Fails if a generation whose bridge pins a TEE registry, the one its portals take co-signatures from, passes with
	// an unchecked hub, for which the enclave signs nothing and no exit pays.
	test("a bridge with a TEE pin is held to the checked hub of that pin, and the unchecked one is refused", async () => {
		const d = await madeHere("testnet-own-g8.json")
		const pin = hubTeeOf(d.bridge)
		expect(pin).toEqual({ teeRegistry: d.bridge.teeRegistry, teeL2Recipient: d.bridge.teeL2Recipient })
		expect(await classPinsProblem(d)).toBeUndefined()
		const unchecked = await hubInstance(tokenBridgeHubArtifact, {
			tokenClassId: d.expected.tokenClassId,
			factory: d.bridge.factory,
			registry: d.bridge.registry,
			...NO_HUB_TEE,
		})
		expect(await classPinsProblem({ ...d, bridge: { ...d.bridge, hub: unchecked.address.toString() as `0x${string}` } })).toMatch(
			/^bridge\.hub .* is not the hub of this tree's/,
		)
		expect(hubTeeOf({ teeRegistry: undefined, teeL2Recipient: undefined })).toEqual(NO_HUB_TEE)
	})
})
