import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync, statSync } from "node:fs"
import { isBuiltin } from "node:module"
import { dirname, join } from "node:path"

/**
 * The enclave's code stays apart. `@pp/tee-policy` is the verification set an enclave runs and a wallet can run too, so
 * nothing it loads imports a Node or Bun module, the enclave runtime or the in-process signer. `@pp/tee-enclave` is the
 * runtime one image holds, so no other workspace depends on it or loads its files, and what its runtime sources load
 * stays inside it and `@pp/tee-policy`. The walk follows static, `require` and literal `import()` specifiers that are
 * relative or `@pp/*` (by the workspace's export under Bun; Bun's scan drops type-only imports). A computed `import()`,
 * a spawned script and a file read by path are not followed.
 */
const ROOT = join(import.meta.dir, "..", "..")
const POLICY = "packages/tee-policy/"
const ENCLAVE = "packages/tee-enclave/"
const SIGNER = "packages/tee-signer/"
const SOURCE = /\.(ts|tsx|mts)$/
/** Tests and tool configs: neither ships in a package's runtime. */
const TEST = /\.(test|spec)\.tsx?$|\.config\.m?ts$/
const DEP_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const
/** The conditions a Bun process matches, first to last; `browser` is not one of them. */
const CONDITIONS = ["bun", "import", "node", "default"]

type Manifest = { name?: string; exports?: unknown } & Partial<Record<(typeof DEP_SECTIONS)[number], Record<string, string>>>

/** The slice of the repository the fence reads; the unit cases pass a fake one. */
export interface Repo {
	/** Every source file under `packages/` and `apps/`, repository-relative. */
	sources: string[]
	/** Every workspace directory, `packages/<name>` or `apps/<name>`. */
	workspaces: string[]
	read(path: string): string
	isFile(path: string): boolean
	manifest(dir: string): Manifest
}

type Edge = { spec: string; target?: string }

/** The repo file a relative specifier names, by TypeScript's extension and index rules. */
function resolveFile(repo: Repo, base: string): string | undefined {
	const stem = base.replace(/\.js$/, "")
	return [base, `${stem}.ts`, `${stem}.tsx`, join(base, "index.ts")].find((c) => repo.isFile(c))
}

/** The file `@pp/<name><sub>` loads under Bun, or undefined when no workspace exports it. */
function exportOf(repo: Repo, name: string, sub: string): string | undefined {
	const dir = repo.workspaces.find((d) => repo.manifest(d).name === `@pp/${name}`)
	const exports = dir === undefined ? undefined : repo.manifest(dir).exports
	const entry = typeof exports === "string" && sub === "" ? exports : (exports as Record<string, unknown> | undefined)?.[`.${sub}`]
	const target =
		typeof entry === "string"
			? entry
			: CONDITIONS.map((c) => (entry as Record<string, unknown> | undefined)?.[c]).find((t) => typeof t === "string")
	return typeof target === "string" && dir !== undefined ? join(dir, target) : undefined
}

function edgesOf(repo: Repo, file: string): Edge[] {
	const code = repo.read(file).replace(/^#!.*/, "")
	return new Bun.Transpiler({ loader: file.endsWith(".tsx") ? "tsx" : "ts" }).scanImports(code).map(({ path: spec }) => {
		if (spec.startsWith(".")) return { spec, target: resolveFile(repo, join(dirname(file), spec)) }
		const [, name, sub] = /^@pp\/([\w-]+)(\/.*)?$/.exec(spec) ?? []
		return { spec, target: name === undefined ? undefined : exportOf(repo, name, sub ?? "") }
	})
}

/** Every repo file the non-test sources under `dir` load, transitively, `dir`'s own included. */
function reached(repo: Repo, dir: string): Set<string> {
	const queue = repo.sources.filter((f) => f.startsWith(dir) && !TEST.test(f))
	const seen = new Set<string>()
	for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
		if (seen.has(file)) continue
		seen.add(file)
		if (SOURCE.test(file)) queue.push(...edgesOf(repo, file).flatMap((e) => e.target ?? []))
	}
	return seen
}

const namesWorkspace = (spec: string, name: string) => spec === `@pp/${name}` || spec.startsWith(`@pp/${name}/`)

/** Rule 1: what `@pp/tee-policy` loads that a pure verification set must not. */
export function policyProblems(repo: Repo): string[] {
	return [...reached(repo, POLICY)].flatMap((file) => [
		...(file.startsWith(ENCLAVE) || file.startsWith(SIGNER) ? [`${file} is in reach of ${POLICY}`] : []),
		...(SOURCE.test(file) ? edgesOf(repo, file) : [])
			.filter(
				({ spec }) =>
					isBuiltin(spec) || spec.startsWith("bun:") || ["tee-enclave", "tee-signer"].some((n) => namesWorkspace(spec, n)),
			)
			.map(({ spec }) => `${file} imports ${spec}`),
	])
}

/** Rule 2: every other workspace's dependency on, or import of, `@pp/tee-enclave`. */
export function enclaveConsumers(repo: Repo): string[] {
	const others = repo.workspaces.filter((d) => `${d}/` !== ENCLAVE)
	const declared = others.flatMap((d) =>
		DEP_SECTIONS.filter((s) => repo.manifest(d)[s]?.["@pp/tee-enclave"] !== undefined).map(
			(s) => `${d}/package.json ${s} names @pp/tee-enclave`,
		),
	)
	const imported = repo.sources
		.filter((f) => !f.startsWith(ENCLAVE) && !TEST.test(f))
		.flatMap((file) =>
			edgesOf(repo, file)
				.filter(({ spec, target }) => namesWorkspace(spec, "tee-enclave") || target?.startsWith(ENCLAVE))
				.map(({ spec }) => `${file} imports ${spec}`),
		)
	return [...declared, ...imported]
}

/** Rule 3: whatever `@pp/tee-enclave` declares or loads beyond itself and `@pp/tee-policy`. */
export function enclaveReach(repo: Repo): string[] {
	const manifest = repo.manifest(ENCLAVE.slice(0, -1))
	const declared = (["dependencies", "optionalDependencies", "peerDependencies"] as const).flatMap((s) =>
		Object.keys(manifest[s] ?? {})
			.filter((name) => name.startsWith("@pp/") && name !== "@pp/tee-policy")
			.map((name) => `${ENCLAVE}package.json ${s} names ${name}`),
	)
	const files = [...reached(repo, ENCLAVE)]
	const strays = files.filter((f) => !f.startsWith(ENCLAVE) && !f.startsWith(POLICY)).map((f) => `${f} is in reach of ${ENCLAVE}`)
	const unresolved = files
		.filter((f) => SOURCE.test(f))
		.flatMap((file) =>
			edgesOf(repo, file)
				.filter(({ spec, target }) => spec.startsWith("@pp/") && target === undefined)
				.map(({ spec }) => `${file} imports ${spec}, which no workspace exports`),
		)
	return [...declared, ...strays, ...unresolved]
}

function liveRepo(): Repo {
	const ls = Bun.spawnSync(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "packages", "apps"], {
		cwd: ROOT,
	})
	const manifests = new Map<string, Manifest>()
	return {
		sources: ls.stdout
			.toString()
			.split("\0")
			.filter((f) => SOURCE.test(f) && existsSync(join(ROOT, f))),
		workspaces: [...new Bun.Glob("{packages,apps}/*/package.json").scanSync({ cwd: ROOT })].map((m) => dirname(m)).sort(),
		read: (path) => readFileSync(join(ROOT, path), "utf8"),
		isFile: (path) => existsSync(join(ROOT, path)) && statSync(join(ROOT, path)).isFile(),
		manifest: (dir) => {
			if (!manifests.has(dir)) manifests.set(dir, JSON.parse(readFileSync(join(ROOT, dir, "package.json"), "utf8")))
			return manifests.get(dir) as Manifest
		},
	}
}

/** A repository of the given files; `package.json` entries become the manifests. */
function fakeRepo(files: Record<string, string>): Repo {
	const manifests = Object.keys(files).filter((f) => f.endsWith("/package.json"))
	return {
		sources: Object.keys(files).filter((f) => SOURCE.test(f)),
		workspaces: manifests.map((m) => dirname(m)),
		read: (path) => files[path] ?? "",
		isFile: (path) => path in files,
		manifest: (dir) => JSON.parse(files[`${dir}/package.json`] ?? "{}"),
	}
}

describe("the fence's checks catch a violation", () => {
	const manifest = (name: string, extra: object = {}) => JSON.stringify({ name, exports: { "./x": "./src/x.ts" }, ...extra })
	const base = {
		"packages/tee-policy/package.json": manifest("@pp/tee-policy"),
		"packages/tee-policy/src/x.ts": `import { z } from "zod"\nexport const x = z`,
		"packages/tee-enclave/package.json": manifest("@pp/tee-enclave", { dependencies: { "@pp/tee-policy": "workspace:*" } }),
		"packages/tee-enclave/src/x.ts": `import { x } from "@pp/tee-policy/x"\nimport { Worker } from "node:worker_threads"\nexport { x, Worker }`,
		"packages/tee-signer/package.json": manifest("@pp/tee-signer"),
		"packages/tee-signer/src/x.ts": "export const k = 1",
		"packages/other/package.json": manifest("@pp/other"),
		"packages/other/src/x.ts": "export const o = 1",
		"apps/web/package.json": manifest("@pp/web"),
		"apps/web/src/main.ts": `import { x } from "@pp/tee-policy/x"\nexport { x }`,
	}

	test("a clean layout passes all three", () => {
		const repo = fakeRepo(base)
		expect([...policyProblems(repo), ...enclaveConsumers(repo), ...enclaveReach(repo)]).toEqual([])
	})

	test("rule 1: a Node, Bun or enclave import anywhere in the policy's reach", () => {
		const repo = fakeRepo({
			...base,
			"packages/tee-policy/src/x.ts": `import "./y"\nimport { k } from "@pp/tee-signer/x"\nexport const x = k`,
			"packages/tee-policy/src/y.ts": `import { readFileSync } from "fs"\nimport { Database } from "bun:sqlite"\nexport { readFileSync, Database }`,
			"packages/tee-policy/src/y.test.ts": `import { test } from "bun:test"\ntest("t", () => {})`,
		})
		expect(policyProblems(repo).sort()).toEqual([
			"packages/tee-policy/src/x.ts imports @pp/tee-signer/x",
			"packages/tee-policy/src/y.ts imports bun:sqlite",
			"packages/tee-policy/src/y.ts imports fs",
			"packages/tee-signer/src/x.ts is in reach of packages/tee-policy/",
		])
	})

	test("rule 2: another workspace that declares, imports or reaches into the enclave", () => {
		const repo = fakeRepo({
			...base,
			"apps/web/package.json": manifest("@pp/web", { devDependencies: { "@pp/tee-enclave": "workspace:*" } }),
			"apps/web/src/main.ts": `import { x } from "@pp/tee-enclave/x"\nexport { x }`,
			"packages/other/src/x.ts": `export { x } from "../../tee-enclave/src/x"`,
		})
		expect(enclaveConsumers(repo).sort()).toEqual([
			"apps/web/package.json devDependencies names @pp/tee-enclave",
			"apps/web/src/main.ts imports @pp/tee-enclave/x",
			"packages/other/src/x.ts imports ../../tee-enclave/src/x",
		])
	})

	test("rule 3: an enclave dependency or load beyond itself and the policy", () => {
		const repo = fakeRepo({
			...base,
			"packages/tee-enclave/package.json": manifest("@pp/tee-enclave", { dependencies: { "@pp/other": "workspace:*" } }),
			"packages/tee-enclave/src/x.ts": `import { o } from "@pp/other/x"\nimport "@pp/missing"\nimport "../../tee-signer/src/x"\nexport { o }`,
		})
		expect(enclaveReach(repo).sort()).toEqual([
			"packages/other/src/x.ts is in reach of packages/tee-enclave/",
			"packages/tee-enclave/package.json dependencies names @pp/other",
			"packages/tee-enclave/src/x.ts imports @pp/missing, which no workspace exports",
			"packages/tee-signer/src/x.ts is in reach of packages/tee-enclave/",
		])
	})
})

describe("the live repository", () => {
	const repo = liveRepo()

	test("the walk sees both packages", () => {
		expect(reached(repo, POLICY).size).toBeGreaterThan(4)
		expect([...reached(repo, ENCLAVE)].some((f) => f.startsWith(ENCLAVE))).toBe(true)
	})

	test("@pp/tee-policy loads no Node or Bun module, no enclave runtime and no signer", () => {
		expect(policyProblems(repo)).toEqual([])
	})

	test("no other workspace depends on or loads @pp/tee-enclave", () => {
		expect(enclaveConsumers(repo)).toEqual([])
	})

	test("@pp/tee-enclave declares and loads no workspace but itself and @pp/tee-policy", () => {
		expect(enclaveReach(repo)).toEqual([])
	})
})
