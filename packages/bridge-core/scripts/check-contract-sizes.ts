/**
 * Fails when a contract compiled from `DEPLOYABLE_ROOTS` is over EIP-170's runtime limit, over EIP-3860's initcode
 * limit by its creation code alone, or links a library; when an artifact is neither a sized contract nor AST-only;
 * when an artifact on `DEPLOYED` is missing or compiled from outside the roots; or when a contract the pins name is
 * not on `DEPLOYED`. Constructor arguments add their ABI encoding to the initcode at deploy, so a deployed contract's
 * initcode margin must cover them. `forge build --sizes` cannot be the gate: it refuses Aztec's `Governance` and the
 * invariant handlers, which no deploy path deploys. Run after `forge build`.
 */
import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { type Artifact, astOnly } from "./check-l1-metadata"
import { EVM_ROOT } from "./gen-remappings"

export const RUNTIME_LIMIT = 24_576
export const INITCODE_LIMIT = 49_152

/** Where every contract a deploy creates must be compiled from. */
export const DEPLOYABLE_ROOTS = ["src/", "test/mocks/"] as const

/**
 * Every artifact under `out/` that a deploy path (the scripts, the testnet and fork tools, the anvil test world)
 * deploys. A new deploy adds its artifact here; the pins below must be a subset.
 */
export const DEPLOYED = [
	"AztecFakes.sol/CapturingInbox.json",
	"AztecFakes.sol/CapturingOutbox.json",
	"AztecFakes.sol/FakeRegistry.json",
	"AztecFakes.sol/FakeRollup.json",
	"CertManager.sol/CertManager.json",
	"MintableERC20.sol/MintableERC20.json",
	"MockCertManager.sol/MockCertManager.json",
	"MockNitroValidator.sol/MockNitroValidator.json",
	"MockPoolVault.sol/MockPoolVault.json",
	"NitroValidator.sol/NitroValidator.json",
	"PortalFactory.sol/PortalFactory.json",
	"ProcessorPortalImpl.sol/ProcessorPortalImpl.json",
	"StubTeeRegistry.sol/StubTeeRegistry.json",
	"TeeRegistry.sol/TeeRegistry.json",
	"TestUsdc.sol/TestUsdc.json",
] as const

/** The pinned lists, keyed by contract name: the testnet deploy's creation codes and the wallet's code pins. */
const PINS = ["packages/testnet/creation-codes.json", "packages/bridge-core/src/client/expected-code.json"]

/** One compiled contract: its artifact under `out/`, its source, its code sizes in bytes, and whether it links. */
export type Sized = { file: string; name: string; source: string; runtime: number; initcode: number; linked: boolean }

type Code = { object?: string; linkReferences?: object }
type Compiled = Omit<Artifact, "bytecode"> & { bytecode?: Code; deployedBytecode?: Code }

/** Hex bytes, where a library's address may still be the 20-byte placeholder solc leaves unlinked. */
const CODE = /^0x(?:[0-9a-fA-F]{2}|__\$[0-9a-f]{34}\$__)*$/
const codeSize = (hex: unknown) => (typeof hex === "string" && CODE.test(hex) ? (hex.length - 2) / 2 : undefined)
const links = (code: Code | undefined) => Object.keys(code?.linkReferences ?? {}).length > 0

function sizeOne(file: string, a: Compiled): Sized | undefined | string {
	if (typeof a.rawMetadata !== "string") return astOnly(a) ? undefined : `${file}: neither a compiled contract nor AST-only`
	const target = Object.entries(JSON.parse(a.rawMetadata).settings?.compilationTarget ?? {})
	const [runtime, initcode] = [codeSize(a.deployedBytecode?.object), codeSize(a.bytecode?.object)]
	if (target.length !== 1 || runtime === undefined || initcode === undefined) {
		return `${file}: no single compilation target, or no runtime and creation code`
	}
	const [[source, name]] = target as [[string, string]]
	return { file, name, source, runtime, initcode, linked: links(a.bytecode) || links(a.deployedBytecode) }
}

/** Every contract artifact under `out` (`build-info/` excluded), and every artifact that is neither one nor AST-only. */
export function readArtifacts(out: string): { sized: Sized[]; malformed: string[] } {
	const sized: Sized[] = []
	const malformed: string[] = []
	const files = readdirSync(out, { recursive: true, encoding: "utf8" })
	for (const file of files.filter((f) => f.endsWith(".json") && !f.startsWith("build-info/")).sort()) {
		const one = sizeOne(file, JSON.parse(readFileSync(join(out, file), "utf8")))
		if (typeof one === "string") malformed.push(one)
		else if (one !== undefined) sized.push(one)
	}
	return { sized, malformed }
}

const deployable = (s: Sized) => DEPLOYABLE_ROOTS.some((root) => s.source.startsWith(root))

/**
 * Every problem: a contract compiled from `DEPLOYABLE_ROOTS` over either limit or linking a library; a `deployed`
 * artifact missing from `out/` or compiled from outside the roots. Empty means clean.
 */
export function sizeProblems(sized: readonly Sized[], deployed: readonly string[]): string[] {
	const over = sized
		.filter(deployable)
		.flatMap((s) => [
			...(s.runtime > RUNTIME_LIMIT ? [`${s.file}: runtime ${s.runtime} B > ${RUNTIME_LIMIT} (EIP-170)`] : []),
			...(s.initcode > INITCODE_LIMIT ? [`${s.file}: creation code ${s.initcode} B > ${INITCODE_LIMIT} (EIP-3860)`] : []),
			...(s.linked ? [`${s.file}: links a library, which this check does not size`] : []),
		])
	const unchecked = deployed.flatMap((file) => {
		const loaded = sized.find((s) => s.file === file)
		if (loaded === undefined) return [`${file}: deployed, but out/ has no such contract`]
		return deployable(loaded) ? [] : [`${file}: deployed, but compiled from ${loaded.source}, outside the roots`]
	})
	return [...over, ...unchecked]
}

/** Every contract the pins name whose artifact `<name>.sol/<name>.json` is not on `deployed`. */
export function unlistedPins(repo: string, deployed: readonly string[]): string[] {
	return PINS.flatMap((pins) =>
		Object.keys(JSON.parse(readFileSync(join(repo, pins), "utf8")))
			.filter((name) => !deployed.includes(`${name}.sol/${name}.json`))
			.map((name) => `${name}: pinned in ${pins}, but not on DEPLOYED`),
	)
}

if (import.meta.main) {
	const repo = join(EVM_ROOT, "..", "..", "..")
	const { sized, malformed } = readArtifacts(join(EVM_ROOT, "out"))
	for (const s of sized.filter(deployable)) {
		console.log(`${s.file.padEnd(52)} runtime ${String(s.runtime).padStart(6)}  creation ${String(s.initcode).padStart(6)}`)
	}
	const problems = [...malformed, ...sizeProblems(sized, DEPLOYED), ...unlistedPins(repo, DEPLOYED)]
	if (problems.length > 0) {
		for (const p of problems) console.error(p)
		console.error(`${relative(repo, join(EVM_ROOT, "out"))}: ${problems.length} problem(s)`)
		process.exit(1)
	}
}
