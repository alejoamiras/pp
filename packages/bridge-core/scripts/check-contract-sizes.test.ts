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

/** A forge artifact for `source:name` at `file`, with runtime and creation code of the given byte lengths. */
function artifact(file: string, source: string, runtime: number, initcode = runtime + 32, linkReferences = {}): void {
	const name = source.replace(/^.*\/|\..*$/g, "")
	const code = (n: number) => ({ object: `0x${"60".repeat(n)}`, linkReferences })
	const rawMetadata = JSON.stringify({ settings: { compilationTarget: { [source]: name } } })
	write(file, { rawMetadata, bytecode: code(initcode), deployedBytecode: code(runtime) })
}

it("refuses a deployable contract one byte over EIP-170 or EIP-3860, or linking a library, wherever out/ puts it", () => {
	artifact("Big.sol/Big.json", "src/Big.sol", 24_577)
	artifact("Both.sol/Both.json", "src/Both.sol", 24_577, 49_153)
	artifact("Edge.sol/Edge.json", "src/Edge.sol", 24_576, 49_152)
	artifact("Init.sol/Init.json", "test/mocks/Init.sol", 100, 49_153)
	artifact("Linked.sol/Linked.json", "src/Linked.sol", 100, 132, { "src/L.sol": { L: [{ start: 1, length: 20 }] } })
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
		"sub/Nested.sol/Nested.json: runtime 24577 B > 24576 (EIP-170)",
	])
})

it("refuses an artifact it cannot size, and passes one that defines no contract", () => {
	write("NoCode.sol/NoCode.json", { rawMetadata: JSON.stringify({ settings: { compilationTarget: { "src/NoCode.sol": "NoCode" } } }) })
	write("NoMeta.sol/NoMeta.json", { abi: [{}], bytecode: { object: "0x60" } })
	write("Lib.sol/Lib.json", { ast: {}, abi: [], bytecode: { object: "0x" } })
	expect(readArtifacts(out)).toEqual({
		sized: [],
		malformed: [
			"NoCode.sol/NoCode.json: no single compilation target, or no runtime and creation code",
			"NoMeta.sol/NoMeta.json: neither a compiled contract nor AST-only",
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
	).toEqual(["TeeRegistry: pinned in packages/bridge-core/src/client/expected-code.json, but not on DEPLOYED"])
})
