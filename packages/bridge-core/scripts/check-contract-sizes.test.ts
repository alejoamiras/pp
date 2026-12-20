import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"
import { INITCODE_LIMIT, RUNTIME_LIMIT, sizedArtifacts, sizeProblems } from "./check-contract-sizes"

let out: string
beforeEach(() => {
	out = mkdtempSync(join(tmpdir(), "contract-sizes-"))
})
afterEach(() => {
	rmSync(out, { recursive: true, force: true })
})

/** A forge artifact for `source:name` at `file`, with runtime and creation code of the given byte lengths. */
function artifact(file: string, source: string, name: string, runtime: number, initcode = runtime + 32): void {
	mkdirSync(dirname(join(out, file)), { recursive: true })
	const code = (n: number) => `0x${"60".repeat(n)}`
	const rawMetadata = JSON.stringify({ settings: { compilationTarget: { [source]: name } } })
	writeFileSync(
		join(out, file),
		JSON.stringify({ rawMetadata, bytecode: { object: code(initcode) }, deployedBytecode: { object: code(runtime) } }),
	)
}

it("refuses a deployable contract one byte over either limit, and sizes no dependency", () => {
	artifact("Big.sol/Big.json", "src/Big.sol", "Big", RUNTIME_LIMIT + 1)
	artifact("Init.sol/Init.json", "test/mocks/Init.sol", "Init", 100, INITCODE_LIMIT + 1)
	artifact("Edge.sol/Edge.json", "src/Edge.sol", "Edge", RUNTIME_LIMIT, INITCODE_LIMIT)
	artifact("Governance.sol/Governance.json", "node_modules/x/src/governance/Governance.sol", "Governance", 27_596)
	artifact("Handler.t.sol/Handler.json", "test/Handler.t.sol", "Handler", 100, 54_097)
	expect(sizeProblems(sizedArtifacts(out), [])).toEqual([
		`src/Big.sol:Big: runtime ${RUNTIME_LIMIT + 1} B > ${RUNTIME_LIMIT} (EIP-170)`,
		`test/mocks/Init.sol:Init: initcode ${INITCODE_LIMIT + 1} B > ${INITCODE_LIMIT} (EIP-3860)`,
	])
})

it("refuses a deployed contract that out/ lacks or that was compiled outside src/ and test/mocks/", () => {
	artifact("Factory.sol/Factory.json", "src/Factory.sol", "Factory", 100)
	artifact("Governance.sol/Governance.json", "node_modules/x/src/governance/Governance.sol", "Governance", 100)
	expect(sizeProblems(sizedArtifacts(out), ["Factory", "Governance", "Missing"])).toEqual([
		"Governance: deployed, but compiled from node_modules/x/src/governance/Governance.sol, outside src/ and test/mocks/",
		"Missing: deployed, but out/ has no Missing.sol/Missing.json",
	])
})
