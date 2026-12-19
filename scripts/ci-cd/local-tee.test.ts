import { expect, test } from "bun:test"
import { existsSync, readFileSync, statSync } from "node:fs"
import { dirname, join } from "node:path"

/**
 * The local stack's enclave registry registers any key against mock attestation contracts, and the dev enclave key
 * is public, so neither may be in reach of a path that deploys to a public chain. bridge-core's `local-tee` is the
 * one module that deploys the mocks and registers the key, and `@pp/tee-signer` holds the key. This walks the static
 * imports from every non-test source file of the testnet and sepolia-fork packages, through relative specifiers and
 * `@pp/*` ones by their workspace's export under Bun (Bun's scan, so type-only imports load nothing), and refuses
 * either module in reach, or a reached file naming a mock contract or the key. A computed `import()`, a spawned
 * script and a file read by path are not followed.
 */
const ROOT = join(import.meta.dir, "..", "..")
const LOCAL_TEE = "packages/bridge-core/scripts/deploy/local-tee.ts"
const TEE_SIGNER = "packages/tee-signer/"
const SOURCE = /\.(ts|tsx|mts)$/
const TEST = /\.(test|spec)\.tsx?$/
const DEV_KEY = /DEV_ENCLAVE_KEY: Hex = "(0x[0-9a-f]{64})"/.exec(readFileSync(join(ROOT, TEE_SIGNER, "src/index.ts"), "utf8"))?.[1]
const NAMED = ["MockNitroValidator", "MockCertManager", DEV_KEY ?? "the dev key"]

/** The repo file a relative specifier names, by TypeScript's extension and index rules. */
function resolveFile(base: string): string | undefined {
	const stem = base.replace(/\.js$/, "")
	return [base, `${stem}.ts`, `${stem}.tsx`, join(base, "index.ts")].find(
		(c) => existsSync(join(ROOT, c)) && statSync(join(ROOT, c)).isFile(),
	)
}

/** The conditions a Bun process matches, first to last; `browser` is not one of them. */
const CONDITIONS = ["bun", "import", "node", "default"]

/** The file `@pp/<pkg><sub>` loads under Bun. */
function exportOf(pkg: string, sub: string): string {
	const exports = JSON.parse(readFileSync(join(ROOT, "packages", pkg, "package.json"), "utf8")).exports
	const entry = typeof exports === "string" && sub === "" ? exports : exports?.[`.${sub}`]
	const target = typeof entry === "string" ? entry : CONDITIONS.map((c) => entry?.[c]).find((t) => typeof t === "string")
	if (typeof target !== "string") throw new Error(`@pp/${pkg}${sub} names no export this walk can follow`)
	return join("packages", pkg, target)
}

function importsOf(file: string): string[] {
	const code = readFileSync(join(ROOT, file), "utf8").replace(/^#!.*/, "")
	return new Bun.Transpiler({ loader: file.endsWith(".tsx") ? "tsx" : "ts" }).scanImports(code).flatMap(({ path }) => {
		if (path.startsWith(".")) return resolveFile(join(dirname(file), path)) ?? []
		const [, pkg, sub] = /^@pp\/([\w-]+)(\/.*)?$/.exec(path) ?? []
		return pkg ? [exportOf(pkg, sub ?? "")] : []
	})
}

/** Every repo file the non-test sources under `dir` load, transitively, `dir`'s own included. */
function reached(dir: string): Set<string> {
	const queue = [...new Bun.Glob("**/*.{ts,tsx,mts}").scanSync({ cwd: join(ROOT, dir) })]
		.filter((f) => !f.includes("node_modules/") && !TEST.test(f))
		.map((f) => join(dir, f))
	const seen = new Set<string>()
	for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
		if (seen.has(file)) continue
		seen.add(file)
		if (SOURCE.test(file)) queue.push(...importsOf(file))
	}
	return seen
}

const leaks = (files: Set<string>) => [
	...[...files].filter((f) => f === LOCAL_TEE || f.startsWith(TEE_SIGNER)),
	...[...files].flatMap((f) =>
		NAMED.filter((name) => readFileSync(join(ROOT, f), "utf8").includes(name)).map((name) => `${f} names ${name}`),
	),
]

test("the testnet and sepolia-fork packages reach neither the mock enclave registry nor the dev enclave key", () => {
	expect(DEV_KEY).toBeDefined()
	for (const dir of ["packages/testnet", "packages/sepolia-fork"]) expect(leaks(reached(dir)), dir).toEqual([])
})

test("the walk sees the local stack reach both, through bridge-core's export", () => {
	const stack = reached("packages/local-stack/src")
	expect(stack.has(LOCAL_TEE)).toBe(true)
	expect([...stack].some((f) => f.startsWith(TEE_SIGNER))).toBe(true)
})
