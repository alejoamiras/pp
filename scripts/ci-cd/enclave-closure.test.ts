/**
 * The enclave image's package store against the lockfile, the load trace and the Dockerfile's prune: the store is
 * the production install of `@pp/tee-enclave` without PRUNED, each pruned package is one the trace never opened, and
 * the build's own closure check passes only on an exact match.
 */
import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
	imageKeeps,
	isPruned,
	PRUNED,
	productionClosure,
	prunedGlobs,
	prunes,
	RUNTIME_LOADS,
	runtimeLoads,
	storeIdentity,
} from "./enclave-closure"

const ROOT = join(import.meta.dir, "..", "..")
const read = (path: string) => readFileSync(join(ROOT, path), "utf8")

/** A list file's `dir<TAB>value` lines, comments dropped, in file order. */
const rows = (path: string): [string, string][] =>
	read(path)
		.split("\n")
		.filter((line) => line !== "" && !line.startsWith("#"))
		.map((line) => {
			const [dir = "", value = "", ...rest] = line.split("\t")
			if (rest.length > 0) throw new Error(`${path}: more than two fields in ${line}`)
			return [dir, value]
		})

const nameOf = (identity: string) => identity.slice(0, identity.lastIndexOf("@"))
const bytewise = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

const closure = rows("enclave/closure.txt")
const allowed = productionClosure(Bun.JSONC.parse(read("bun.lock")) as Parameters<typeof productionClosure>[0], "packages/tee-enclave")
const trace = new Map(rows("enclave/load-trace.txt"))

/** Runs the build script's own closure comparison; true when it reports a match. */
function closureCheck(dir: string, built: string | undefined, committed: string): boolean {
	const builtPath = join(dir, "built.txt")
	rmSync(builtPath, { force: true })
	if (built !== undefined) writeFileSync(builtPath, built)
	writeFileSync(join(dir, "committed.txt"), committed)
	const script = 'source scripts/enclave/build-enclave.sh && check_closure "$1" "$2"'
	const r = Bun.spawnSync(["bash", "-c", script, "check", builtPath, join(dir, "committed.txt")], { cwd: ROOT })
	return r.exitCode === 0 && r.stdout.toString().includes("enclave: the package store matches enclave/closure.txt")
}

describe("enclave package store", () => {
	test("the Dockerfile deletes the store entries of PRUNED, and every link to them, and checks both", () => {
		const dockerfile = read("enclave/Dockerfile")
		const globs = (pattern: RegExp) => pattern.exec(dockerfile)?.[1]?.trim().split(/\s+/)
		expect(globs(/cd node_modules\/\.bun; \\\n\s*rm -rf ([^;]+);/)).toEqual(prunedGlobs())
		expect(globs(/if ls -d ([^;]+?) 2>\/dev\/null/)).toEqual(prunedGlobs())
		const patterns = (name: string) => new RegExp(`${name}="([^"]+)"`).exec(dockerfile)?.[1]?.split(" -o ")
		expect(patterns("links")).toEqual(PRUNED.map((p) => `-path */node_modules/${p}`))
		const scoped = PRUNED.filter((p) => p.endsWith("/*"))
		expect(patterns("scopes")).toEqual(scoped.map((p) => `-path */node_modules/${p.slice(0, -2)}`))
		// The whole tree: the install links a workspace's own dependencies under /app/packages/*/node_modules.
		expect(dockerfile).toContain("find /app -xtype l \\( $links \\) -delete; \\\n")
		expect(dockerfile).toContain("find /app -type d -empty \\( $scopes \\) -delete; \\\n")
		expect(dockerfile).toContain("if find /app \\( $scopes -o $links \\) | grep .; then echo 'pruned links remain' >&2; exit 1; fi\n")
	})

	test("closure.txt lists, sorted bytewise, packages the lockfile resolves for @pp/tee-enclave, and none of PRUNED", () => {
		const dirs = closure.map(([dir]) => dir)
		expect(dirs.length).toBeGreaterThan(0)
		expect(dirs).toEqual([...dirs].sort(bytewise))
		expect(dirs.filter((d) => !allowed.has(storeIdentity(d)))).toEqual([])
		expect(dirs.filter((d) => isPruned(nameOf(storeIdentity(d))))).toEqual([])
		const names = [...allowed].map(nameOf)
		expect(PRUNED.filter((entry) => !names.some((n) => prunes(entry, n)))).toEqual([])
	})

	test("the load trace opened no file of a pruned package, and closure.txt marks loaded what it opened", () => {
		const pruned = [...trace].filter(([dir]) => isPruned(nameOf(storeIdentity(dir))))
		expect(PRUNED.filter((entry) => !pruned.some(([dir]) => prunes(entry, nameOf(storeIdentity(dir)))))).toEqual([])
		expect(pruned.filter(([, verdict]) => verdict !== "none")).toEqual([])
		// A bumped pruned package needs a trace of its own version.
		const traced = new Set(pruned.map(([dir]) => storeIdentity(dir)))
		expect([...allowed].filter((id) => isPruned(nameOf(id)) && !traced.has(id))).toEqual([])
		expect([...trace.values()].filter((v) => v !== "code" && v !== "none")).toEqual([])
		expect(closure.filter(([dir]) => !trace.has(dir))).toEqual([])
		for (const [dir, marks] of closure) {
			expect(["", "net", "loaded", "net,loaded"], dir).toContain(marks)
			expect(marks.endsWith("loaded"), dir).toBe(trace.get(dir) === "code")
		}
	})

	test("nothing the image runs, its packages' files included, imports a pruned package other than as a type, and its own run-time loads are the listed ones", async () => {
		// The Dockerfile's module-graph check finds the same thing, but only inside an image build.
		const entrypoints = ["packages/tee-enclave/src", "packages/tee-policy/src"].flatMap((dir) =>
			[...new Bun.Glob("**/*.ts").scanSync(join(ROOT, dir))]
				.map((f) => `${dir}/${f}`)
				.filter(imageKeeps)
				.map((f) => join(ROOT, f)),
		)
		const packageOf = (spec: string) =>
			spec
				.split("/")
				.slice(0, spec.startsWith("@") ? 2 : 1)
				.join("/")
		const pruned: string[] = []
		const own = new Set<string>()
		let fromPackages = 0
		const build = await Bun.build({
			entrypoints,
			target: "bun",
			throw: false,
			plugins: [
				{
					name: "pruned-imports",
					setup(b) {
						b.onResolve({ filter: /.*/ }, ({ path, importer }) => {
							if (importer.includes("/node_modules/")) fromPackages++
							if (isPruned(packageOf(path))) pruned.push(`${importer.slice(ROOT.length + 1)} imports ${path}`)
							return undefined
						})
						b.onLoad({ filter: /\.ts$/ }, ({ path }) => {
							if (!path.includes("/node_modules/")) own.add(path)
							return undefined
						})
					},
				},
			],
		})
		expect(build.logs.map(String)).toEqual([])
		expect(fromPackages).toBeGreaterThan(0)
		expect(pruned).toEqual([])
		// The bundler follows static imports only: what the image's own sources load past them is listed and checked.
		const loads = Object.fromEntries(
			[...own]
				.map((path) => [path.slice(ROOT.length + 1), runtimeLoads(readFileSync(path, "utf8"))] as const)
				.filter(([, found]) => found.length > 0),
		)
		expect(loads).toEqual(RUNTIME_LOADS)
		const unsafe = Object.entries(RUNTIME_LOADS).flatMap(([file, targets]) =>
			targets.filter((t) =>
				t.startsWith("require ") ? isPruned(packageOf(t.slice(8))) : !entrypoints.includes(join(ROOT, dirname(file), t.slice(4))),
			),
		)
		expect(unsafe).toEqual([])
	})

	test("a run-time load is read as its literal target, a computed one as unknown, and any other use of a loader as unrecognized", () => {
		const source = [
			'import { createRequire } from "node:module"',
			"// require(target) in a comment, and /* module.require(x) */",
			"const load = createRequire(import.meta.url)",
			'const pruned = load("viem")',
			'const x: typeof import("ws") = load(name)',
			'const chained = createRequire(import.meta.url)("ethers")',
			"await import(base + name)",
			"require(name)",
			'new Worker(new URL("./entry.ts", import.meta.url))',
			"new Worker(new URL(join(dir, name), import.meta.url))",
			'new URL("https://example.org")',
			'await import("static-is-bundled")',
			"const alias = load",
			"module.require(name)",
			"const req = require",
			"process.dlopen(handle, path)",
		].join("\n")
		expect(runtimeLoads(source)).toEqual([
			"require viem",
			"computed",
			"require ethers",
			"computed",
			"computed",
			"url ./entry.ts",
			"computed",
			"unrecognized load",
			"computed",
			"unrecognized require",
			"unrecognized dlopen",
		])
	})

	test("the image keeps every source but test files and the enclave's src/testing, as the Dockerfile deletes them", () => {
		const files = [
			"packages/tee-enclave/src/a.ts",
			"packages/tee-enclave/src/a.test.ts",
			"packages/tee-enclave/src/testing/b.ts",
			"packages/tee-policy/src/c.test.ts",
			"packages/tee-policy/src/testing/d.ts",
		]
		expect(files.filter(imageKeeps)).toEqual(["packages/tee-enclave/src/a.ts", "packages/tee-policy/src/testing/d.ts"])
		const deletes = read("enclave/Dockerfile")
		expect(deletes).toContain("find packages -name '*.test.ts' -delete")
		expect(deletes).toContain("rm -rf packages/tee-enclave/src/testing")
		expect([...deletes.matchAll(/rm -rf packages\/\S+/g)].map((m) => m[0])).toEqual(["rm -rf packages/tee-enclave/src/testing"])
	})

	test("the closure check passes only on an exact match", () => {
		const dir = mkdtempSync(join(tmpdir(), "enclave-closure-"))
		try {
			const list = "# header\na@1.0.0\tnet\nb@2.0.0\t\n"
			expect(closureCheck(dir, list, list), "equal lists").toBe(true)
			expect(closureCheck(dir, list.replace("\tnet", "\tnet,loaded"), list), "a new mark").toBe(false)
			expect(closureCheck(dir, `${list}c@3.0.0\t\n`, list), "a new package").toBe(false)
			expect(closureCheck(dir, list.replace("b@2.0.0", "b@2.0.1"), list), "a version bump").toBe(false)
			expect(closureCheck(dir, "", ""), "an empty build list").toBe(false)
			expect(closureCheck(dir, undefined, list), "no build list").toBe(false)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
