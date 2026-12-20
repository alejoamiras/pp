import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, expect, it } from "vitest"
import { DEPLOYED, readArtifacts, sizeProblems, unlistedPins } from "./check-contract-sizes"

const REPO = fileURLToPath(new URL("../../..", import.meta.url))

let out: string
beforeEach(() => {
	out = mkdtempSync(join(tmpdir(), "contract-sizes-"))
})
afterEach(() => {
	rmSync(out, { recursive: true, force: true })
})

function write(file: string, body: object): void {
	mkdirSync(dirname(join(out, file)), { recursive: true })
	writeFileSync(join(out, file), JSON.stringify(body))
}

/**
 * A forge artifact at `file` for the contract named after `source`'s file, with runtime and creation code of the given
 * byte lengths and the given link references on each.
 */
function artifact(file: string, source: string, runtime: number, initcode = runtime + 32, links: Links = {}): void {
	const name = source.replace(/^.*\/|\..*$/g, "")
	const code = (n: number, linkReferences?: object) =>
		linkReferences === undefined
			? { object: `0x${"60".repeat(n)}`, linkReferences: {} }
			: { object: `0x${PLACEHOLDER}${"60".repeat(n - 20)}`, linkReferences }
	const rawMetadata = JSON.stringify({ settings: { compilationTarget: { [source]: name } } })
	write(file, { rawMetadata, bytecode: code(initcode, links.creation), deployedBytecode: code(runtime, links.runtime) })
}
type Links = { creation?: object; runtime?: object }
const LIB = { "src/L.sol": { L: [{ start: 0, length: 20 }] } }
const PLACEHOLDER = `__$${"ab".repeat(17)}$__`

it("refuses a deployable contract one byte over EIP-170 or EIP-3860, or linking a library, wherever out/ puts it", () => {
	artifact("Big.sol/Big.json", "src/Big.sol", 24_577)
	artifact("Both.sol/Both.json", "src/Both.sol", 24_577, 49_153)
	artifact("Edge.sol/Edge.json", "src/Edge.sol", 24_576, 49_152)
	artifact("Init.sol/Init.json", "test/mocks/Init.sol", 100, 49_153)
	artifact("Linked.sol/Linked.json", "src/Linked.sol", 100, 132, { creation: LIB })
	artifact("RuntimeLinked.sol/RuntimeLinked.json", "src/RuntimeLinked.sol", 100, 132, { runtime: LIB })
	artifact("Nitro.sol/Nitro.nitro.json", "src/Nitro.sol", 24_577)
	artifact("sub/Nested.sol/Nested.json", "src/sub/Nested.sol", 24_577)
	artifact("Governance.sol/Governance.json", "node_modules/x/Governance.sol", 27_596)
	artifact("Handler.t.sol/Handler.json", "test/Handler.t.sol", 100, 54_097)
	write("build-info/abc.json", { id: "abc" })
	const { sized, malformed } = readArtifacts(out)
	expect(malformed).toEqual([])
	expect(sizeProblems(sized, [])).toEqual([
		"Big.sol/Big.json: runtime 24577 B > 24576 (EIP-170)",
		"Both.sol/Both.json: runtime 24577 B > 24576 (EIP-170)",
		"Both.sol/Both.json: creation code 49153 B > 49152 (EIP-3860)",
		"Init.sol/Init.json: creation code 49153 B > 49152 (EIP-3860)",
		"Linked.sol/Linked.json: links a library, which this check does not size",
		"Nitro.sol/Nitro.nitro.json: runtime 24577 B > 24576 (EIP-170)",
		"RuntimeLinked.sol/RuntimeLinked.json: links a library, which this check does not size",
		"sub/Nested.sol/Nested.json: runtime 24577 B > 24576 (EIP-170)",
	])
})

it("refuses an artifact it cannot size, and passes one that defines no contract", () => {
	const compiled = (file: string, target: object, bytecode?: string, deployedBytecode?: string) =>
		write(file, {
			rawMetadata: JSON.stringify({ settings: { compilationTarget: target } }),
			bytecode: { object: bytecode },
			deployedBytecode: { object: deployedBytecode },
		})
	compiled("NoCode.sol/NoCode.json", { "src/NoCode.sol": "NoCode" })
	compiled("NoCreation.sol/NoCreation.json", { "src/NoCreation.sol": "NoCreation" }, undefined, "0x60")
	compiled("NoRuntime.sol/NoRuntime.json", { "src/NoRuntime.sol": "NoRuntime" }, "0x60")
	compiled("NoPrefix.sol/NoPrefix.json", { "src/NoPrefix.sol": "NoPrefix" }, "0x60", "ff0x60")
	compiled("Odd.sol/Odd.json", { "src/Odd.sol": "Odd" }, "0x60", "0x606")
	compiled("NotHex.sol/NotHex.json", { "src/NotHex.sol": "NotHex" }, "0x60", "0xzz")
	compiled("Two.sol/Two.json", { "src/Two.sol": "Two", "src/Other.sol": "Other" }, "0x60", "0x60")
	write("NoMeta.sol/NoMeta.json", { abi: [{}], bytecode: { object: "0x60" } })
	write("Lib.sol/Lib.json", { ast: {}, abi: [], bytecode: { object: "0x" } })
	const unsized = ": no single compilation target, or no runtime and creation code"
	expect(readArtifacts(out)).toEqual({
		sized: [],
		malformed: [
			`NoCode.sol/NoCode.json${unsized}`,
			`NoCreation.sol/NoCreation.json${unsized}`,
			"NoMeta.sol/NoMeta.json: neither a compiled contract nor AST-only",
			`NoPrefix.sol/NoPrefix.json${unsized}`,
			`NoRuntime.sol/NoRuntime.json${unsized}`,
			`NotHex.sol/NotHex.json${unsized}`,
			`Odd.sol/Odd.json${unsized}`,
			`Two.sol/Two.json${unsized}`,
		],
	})
})

it("refuses a deployed artifact out/ lacks at that path or compiled outside src/ and test/mocks/", () => {
	artifact("Factory.sol/Factory.json", "src/Factory.sol", 100)
	artifact("Fakes.sol/FakeInbox.json", "test/mocks/FakeInbox.sol", 100)
	artifact("Prof.sol/Prof.nitro.json", "src/Prof.sol", 100)
	artifact("Harness.sol/Harness.json", "test/Harness.sol", 100)
	const deployed = ["Factory.sol/Factory.json", "Fakes.sol/FakeInbox.json", "Prof.sol/Prof.json", "Harness.sol/Harness.json"]
	expect(sizeProblems(readArtifacts(out).sized, deployed)).toEqual([
		"Prof.sol/Prof.json: deployed, but out/ has no such contract",
		"Harness.sol/Harness.json: deployed, but compiled from test/Harness.sol, outside the roots",
	])
})

it("holds every pinned contract to DEPLOYED", () => {
	expect(unlistedPins(REPO, DEPLOYED)).toEqual([])
	expect(
		unlistedPins(
			REPO,
			DEPLOYED.filter((f) => !f.startsWith("PortalFactory.sol/")),
		),
	).toEqual(["PortalFactory: pinned in packages/testnet/creation-codes.json, but not on DEPLOYED"])
	expect(
		unlistedPins(
			REPO,
			DEPLOYED.filter((f) => !f.startsWith("TeeRegistry.sol/")),
		),
	).toEqual([
		"TeeRegistry: pinned in packages/testnet/creation-codes.json, but not on DEPLOYED",
		"TeeRegistry: pinned in packages/bridge-core/src/client/expected-code.json, but not on DEPLOYED",
	])
})
