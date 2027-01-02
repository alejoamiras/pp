import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, test } from "vitest"
import { hubInstance, NO_HUB_TEE } from "@pp/bridge-spec/aztec/hub-address"
import { tokenBridgeHubArtifact } from "@pp/bridge-core/artifacts"
import { classPinsProblem, hubTeeOf, treeHub, treeTokenClassId } from "./class-pins"
import { parseDeployment, requireSections } from "./schema"
import { committedDeployments } from "./test-support"

const FILES = committedDeployments()
// A file without a bridge awaits its deploy, whose candidate becomes that section.
const AWAITING = [...FILES].filter(([, d]) => d.bridge === undefined).map(([f]) => f)

/** The own template, in today's form with generation 1's classes; `pinned` binds its bridge to a standalone TEE registry. */
function template(pinned = false) {
	const own = JSON.parse(readFileSync(resolve(import.meta.dirname, "../fixtures/testnet-own.template.json"), "utf8"))
	if (!pinned) return requireSections(parseDeployment(own), ["bridge", "expected"])
	const recipient = `0x${"2a".repeat(32)}`
	const tee = {
		registry: `0x${"7e".repeat(20)}`,
		certManager: `0x${"7c".repeat(20)}`,
		nitroValidator: `0x${"7d".repeat(20)}`,
		deployBlock: "1",
	}
	const pin = { teeRegistry: tee.registry, pcr0Hash: `0x${"5e".repeat(32)}`, teeL2Recipient: recipient }
	const bound = { ...own, tee, expected: { ...own.expected, teeL2Recipient: recipient }, bridge: { ...own.bridge, ...pin } }
	return requireSections(parseDeployment(bound), ["bridge", "expected"])
}

/** `d` as if this tree had deployed it: its token class and hub are this tree's. */
async function madeHere(d: ReturnType<typeof template>) {
	const expected = { ...d.expected, tokenClassId: (await treeTokenClassId()) as `0x${string}` }
	return { ...d, expected, bridge: { ...d.bridge, hub: (await treeHub(d.bridge)).address.toString() as `0x${string}` } }
}

describe("class pins", () => {
	test("this tree builds exactly the deployed files its bridge contracts made", async () => {
		// Only a tree whose bridge contracts made a file builds it; a deploy from this tree adds its file here.
		const built: string[] = []
		for (const [name, d] of FILES)
			if (!AWAITING.includes(name) && (await classPinsProblem(requireSections(d, ["bridge", "expected"]))) === undefined)
				built.push(name)
		expect(built).toEqual([])
	})

	test("a file awaiting its deploy pins the token class this tree builds", async () => {
		expect(AWAITING).toEqual([])
		for (const name of AWAITING)
			expect(BigInt(FILES.get(name)?.expected?.tokenClassId ?? 0), name).toBe(BigInt(await treeTokenClassId()))
	})

	test("a file this tree made passes; another hub, factory or registry is refused naming this tree's hub class, the derived hub and the file's", async () => {
		const d = await madeHere(template())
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
		const d = await madeHere(template(true))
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
