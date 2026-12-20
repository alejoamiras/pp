/**
 * Writes `src/client/expected-code.json` from forge's `out/`: for each contract the wallet checks on L1, the runtime
 * code's length, its keccak256 with every immutable zeroed, and where each immutable sits. `--check` fails when the
 * committed file differs from what `out/` gives, so a contract or compiler change that skips regeneration fails CI.
 * Run after `forge build`; foundry.toml's `ast = true` is what names the immutables.
 */
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { isDeepStrictEqual } from "node:util"
import { type Hex, hexToBytes, keccak256 } from "viem"
import type { CodeRange, ExpectedCode } from "../src/client/code-pin"
import { zeroImmutables } from "../src/client/code-pin"
import { EVM_ROOT } from "./gen-remappings"

/** The contracts `tee-pin.ts` checks, with the source each must be compiled from; mocks run on a local stack only. */
export const CHECKED = [
	{ name: "ProcessorPortalImpl", source: "src/ProcessorPortalImpl.sol" },
	{ name: "TeeRegistry", source: "src/tee/TeeRegistry.sol" },
	{ name: "NitroValidator", source: "src/tee/nitro/NitroValidator.sol" },
	{ name: "CertManager", source: "src/tee/nitro/CertManager.sol" },
	{ name: "MockNitroValidator", source: "test/mocks/MockNitroValidator.sol", localOnly: true },
	{ name: "MockCertManager", source: "test/mocks/MockCertManager.sol", localOnly: true },
] as const

export const EXPECTED_CODE_PATH = join(fileURLToPath(import.meta.url), "..", "..", "src", "client", "expected-code.json")

type Reference = { start: number; length: number }
export type Artifact = {
	rawMetadata?: string
	ast?: unknown
	deployedBytecode?: {
		object?: string
		immutableReferences?: Record<string, Reference[]> | null
		linkReferences?: Record<string, unknown>
	}
}

/** Every immutable state variable declared anywhere in `ast`, by node id. */
function immutableNames(ast: unknown): Map<string, string> {
	const names = new Map<string, string>()
	const visit = (node: unknown): void => {
		if (Array.isArray(node)) {
			for (const child of node) visit(child)
			return
		}
		if (typeof node !== "object" || node === null) return
		const n = node as Record<string, unknown>
		if (n.nodeType === "VariableDeclaration" && n.mutability === "immutable") names.set(String(n.id), String(n.name))
		for (const value of Object.values(n)) visit(value)
	}
	visit(ast)
	return names
}

function compiledFrom(a: Artifact): Record<string, string> {
	return typeof a.rawMetadata === "string" ? (JSON.parse(a.rawMetadata).settings?.compilationTarget ?? {}) : {}
}

/**
 * The expectation for `c` from its artifact.
 * @throws Error when the artifact is not `c.source`'s compiled `c.name`, has no runtime code or AST, links a library,
 *   or reads an immutable its AST does not name, names twice, or reads in a range that is not one word
 */
export function expectedCodeOf(a: Artifact, c: (typeof CHECKED)[number]): ExpectedCode {
	const at = `${c.source}:${c.name}`
	if (compiledFrom(a)[c.source] !== c.name) throw new Error(`${at}: the artifact is not this contract's`)
	const object = a.deployedBytecode?.object
	if (!object || object === "0x") throw new Error(`${at}: no runtime code`)
	if (Object.keys(a.deployedBytecode?.linkReferences ?? {}).length > 0) throw new Error(`${at}: links a library`)
	if (a.ast === undefined) throw new Error(`${at}: no AST in the artifact (foundry.toml sets ast = true)`)
	const names = immutableNames(a.ast)
	const immutables: Record<string, CodeRange[]> = {}
	for (const [id, refs] of Object.entries(a.deployedBytecode?.immutableReferences ?? {})) {
		const name = names.get(id)
		if (name === undefined) throw new Error(`${at}: immutable ${id} is not named in the AST`)
		if (Object.hasOwn(immutables, name)) throw new Error(`${at}: two immutables named ${name}`)
		if (refs.some((r) => r.length !== 32)) throw new Error(`${at}: ${name} has a reference that is not one word`)
		immutables[name] = refs.map((r) => [r.start, r.length] as const).sort((x, y) => x[0] - y[0])
	}
	const code = hexToBytes(object as Hex)
	const zeroedHash = keccak256(zeroImmutables(code, immutables))
	return { length: code.length, zeroedHash, immutables, ...("localOnly" in c ? { localOnly: true as const } : {}) }
}

/** Every `CHECKED` contract's expectation, read from `out`. */
export function expectedCode(out = join(EVM_ROOT, "out")): Record<string, ExpectedCode> {
	const read = (name: string): Artifact => JSON.parse(readFileSync(join(out, `${name}.sol`, `${name}.json`), "utf8"))
	return Object.fromEntries(CHECKED.map((c) => [c.name, expectedCodeOf(read(c.name), c)]))
}

const isMain = process.argv[1] ? fileURLToPath(import.meta.url) === process.argv[1] : false
if (isMain) {
	const fresh = expectedCode()
	if (process.argv.includes("--check")) {
		const committed = JSON.parse(readFileSync(EXPECTED_CODE_PATH, "utf8"))
		if (!isDeepStrictEqual(committed, JSON.parse(JSON.stringify(fresh)))) {
			console.error(
				"src/client/expected-code.json differs from forge's out/: run `bun packages/bridge-core/scripts/expected-code.ts`",
			)
			process.exit(1)
		}
		console.log("expected-code.json matches forge's out/")
	} else {
		writeFileSync(EXPECTED_CODE_PATH, `${JSON.stringify(fresh, null, "\t")}\n`)
		console.log(`wrote ${Object.keys(fresh).length} contracts to src/client/expected-code.json`)
	}
}
