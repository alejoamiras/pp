/**
 * Fails when a contract a deploy can create is over EIP-170's runtime limit or EIP-3860's initcode limit, or when a
 * contract the deploy paths name is not one this check sizes. `forge build --sizes` cannot be the gate: it judges
 * every contract in the compile, Aztec's own `Governance` (pulled in by `IRollup.sol`, never deployed from here)
 * included. Run after `forge build`.
 */
import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { EVM_ROOT } from "./gen-remappings"

export const RUNTIME_LIMIT = 24_576
export const INITCODE_LIMIT = 49_152

/** Where every contract a deploy creates must be compiled from; everything else in `out/` is a dependency or a test. */
export const DEPLOYABLE_ROOTS = ["src/", "test/mocks/"] as const

/** One compiled contract: its artifact under `out/`, the source it was compiled from, and its code sizes in bytes. */
export type Sized = { file: string; name: string; source: string; runtime: number; initcode: number }

type Artifact = { rawMetadata?: unknown; bytecode?: { object?: string }; deployedBytecode?: { object?: string } }

const bytes = (hex: string | undefined) => Math.max(0, ((hex ?? "0x").length - 2) / 2)

/** Every artifact under `out` (build-info excluded) that names its compilation target. */
export function sizedArtifacts(out: string): Sized[] {
	return readdirSync(out, { recursive: true, encoding: "utf8" })
		.filter((f) => f.endsWith(".json") && !f.startsWith("build-info"))
		.sort()
		.flatMap((file) => {
			const a: Artifact = JSON.parse(readFileSync(join(out, file), "utf8"))
			if (typeof a.rawMetadata !== "string") return []
			const target: Record<string, string> = JSON.parse(a.rawMetadata).settings?.compilationTarget ?? {}
			return Object.entries(target).map(([source, name]) => ({
				file,
				name,
				source,
				runtime: bytes(a.deployedBytecode?.object),
				initcode: bytes(a.bytecode?.object),
			}))
		})
}

const deployable = (s: Sized) => DEPLOYABLE_ROOTS.some((root) => s.source.startsWith(root))

/**
 * Every problem: a deployable contract over either limit; a `deployed` name with no plain `<name>.sol/<name>.json`
 * artifact (the one the deploy loaders read), or whose artifact was compiled from outside `DEPLOYABLE_ROOTS`, so the
 * size limits never looked at it. Empty means clean.
 */
export function sizeProblems(sized: readonly Sized[], deployed: readonly string[]): string[] {
	const over = sized
		.filter(deployable)
		.flatMap((s) => [
			...(s.runtime > RUNTIME_LIMIT ? [`${s.source}:${s.name}: runtime ${s.runtime} B > ${RUNTIME_LIMIT} (EIP-170)`] : []),
			...(s.initcode > INITCODE_LIMIT ? [`${s.source}:${s.name}: initcode ${s.initcode} B > ${INITCODE_LIMIT} (EIP-3860)`] : []),
		])
	const unchecked = [...new Set(deployed)].sort().flatMap((name) => {
		const loaded = sized.find((s) => s.file === join(`${name}.sol`, `${name}.json`))
		if (loaded === undefined) return [`${name}: deployed, but out/ has no ${name}.sol/${name}.json`]
		return deployable(loaded)
			? []
			: [`${name}: deployed, but compiled from ${loaded.source}, outside ${DEPLOYABLE_ROOTS.join(" and ")}`]
	})
	return [...over, ...unchecked]
}

/** Names passed as a literal to an artifact loader a deploy path uses: `deployEvm(l1, "<Name>")`, `forgeArtifact("<Name>")`, … */
const LOADER_CALL = /\b(?:deployEvm|evmArtifact|forgeArtifact|artifact)\((?:[^()"]*,\s*)?"([A-Z][A-Za-z0-9_]*)"/g

/** The source trees that deploy from `contracts/bridge/evm/out`, tests excluded. */
const DEPLOY_SOURCES = ["packages/bridge-core/scripts", "packages/testnet/src", "packages/sepolia-fork/src", "packages/local-stack/src"]

/** The pinned lists: what the testnet deploy's creation codes and the wallet's code pins name. */
const PINNED = ["packages/testnet/creation-codes.json", "packages/bridge-core/src/client/expected-code.json"]

/** Every contract name the deploy paths name, from the pinned lists and the loaders' literal arguments. */
export function deployedNames(repo: string): string[] {
	const pinned = PINNED.flatMap((f) => Object.keys(JSON.parse(readFileSync(join(repo, f), "utf8"))))
	const called = DEPLOY_SOURCES.flatMap((dir) =>
		readdirSync(join(repo, dir), { recursive: true, encoding: "utf8" })
			.filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
			.flatMap((f) => [...readFileSync(join(repo, dir, f), "utf8").matchAll(LOADER_CALL)].map((m) => m[1]!)),
	)
	return [...new Set([...pinned, ...called])].sort()
}

if (import.meta.main) {
	const repo = join(EVM_ROOT, "..", "..", "..")
	const sized = sizedArtifacts(join(EVM_ROOT, "out"))
	const deployed = deployedNames(repo)
	for (const s of sized.filter(deployable)) {
		console.log(
			`${s.name.padEnd(28)} runtime ${String(s.runtime).padStart(6)}  initcode ${String(s.initcode).padStart(6)}  ${s.source}`,
		)
	}
	const problems = sizeProblems(sized, deployed)
	console.log(`deployed: ${deployed.join(", ")}`)
	if (problems.length > 0) {
		for (const p of problems) console.error(p)
		console.error(`${relative(repo, join(EVM_ROOT, "out"))}: ${problems.length} problem(s)`)
		process.exit(1)
	}
}
