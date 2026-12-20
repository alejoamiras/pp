import { existsSync, readFileSync, statSync } from "node:fs"
import { dirname, join, posix } from "node:path"

/**
 * The static import graph the fence tests walk. An edge is a specifier Bun's scan reports (static, `require` and literal
 * `import()`; type-only imports load nothing and are dropped); a relative one is followed by TypeScript's extension and
 * index rules, an `@pp/*` one by its workspace's export under Bun, and either one the walk cannot follow is unresolved,
 * which a fence reports rather than skips. Not followed: a computed `import()`, `createRequire(...)(...)`, a
 * `new Worker(new URL(..., import.meta.url))` entry, a spawned script, a file read by path, and the imports of a `.js`
 * or `.mjs` source, which the walk can reach but never scans.
 */
const ROOT = join(import.meta.dir, "..", "..")
export const SOURCE = /\.(ts|tsx|mts)$/
/** Tests and tool configs: neither ships in a package's runtime. */
export const TEST = /\.(test|spec)\.(tsx?|mts)$|\.config\.m?ts$/
export const DEP_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const
/** The conditions a Bun process matches; an exports object takes the first of its keys among them, so key order decides. */
const CONDITIONS = new Set(["bun", "node", "import", "default"])
const EXTENSIONS = ["ts", "tsx", "mts"]

export type Manifest = { name?: string; exports?: unknown } & Partial<Record<(typeof DEP_SECTIONS)[number], Record<string, string>>>

/** The slice of the repository a fence reads; unit cases pass a fake one. */
export interface Repo {
	/** Every TypeScript source under `packages/`, `apps/` and `scripts/`, repository-relative. */
	sources: string[]
	/** Every workspace directory, `packages/<name>` or `apps/<name>`. */
	workspaces: string[]
	read(path: string): string
	isFile(path: string): boolean
	/** The manifest in `dir`; `"."` is the root's. */
	manifest(dir: string): Manifest
}

/** A specifier a file loads; `local` when it is relative or `@pp/*`, with the repo file it resolves to if the walk can tell. */
export type Edge = { spec: string; local: boolean; target?: string }

function resolveFile(repo: Repo, base: string): string | undefined {
	const stem = base.replace(/\.(m?js|jsx)$/, "")
	const candidates = [base, ...EXTENSIONS.map((e) => `${stem}.${e}`), ...EXTENSIONS.map((e) => join(base, `index.${e}`))]
	return candidates.find((c) => repo.isFile(c))
}

/** The path an exports entry gives under Bun: a string, or the first matching condition's, nested conditions included. */
function conditionTarget(entry: unknown): string | undefined {
	if (typeof entry === "string") return entry
	if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return undefined
	for (const [key, value] of Object.entries(entry)) {
		const target = CONDITIONS.has(key) ? conditionTarget(value) : undefined
		if (target !== undefined) return target
	}
	return undefined
}

/**
 * The file `@pp/<name><sub>` loads under Bun; undefined for a `main`-only manifest, a wildcard subpath, no such export
 * or an export whose file is missing.
 */
function exportOf(repo: Repo, name: string, sub: string): string | undefined {
	const dir = repo.workspaces.find((d) => repo.manifest(d).name === `@pp/${name}`)
	if (dir === undefined) return undefined
	const { exports } = repo.manifest(dir)
	const subpaths = typeof exports === "object" && exports !== null && Object.keys(exports).every((k) => k.startsWith("."))
	const target = conditionTarget(subpaths ? (exports as Record<string, unknown>)[`.${sub}`] : sub === "" ? exports : undefined)
	return target !== undefined && repo.isFile(join(dir, target)) ? join(dir, target) : undefined
}

/**
 * A relative or `@pp/*` specifier without the `?query`, `#hash` or trailing slash Bun accepts on it, all of which load
 * the same file.
 */
export const bareSpec = (spec: string) =>
	spec.startsWith(".") || spec.startsWith("@pp/") ? spec.replace(/[?#].*$/, "").replace(/(.)\/+$/, "$1") : spec

function edgeOf(repo: Repo, file: string, spec: string): Edge {
	const path = bareSpec(spec)
	if (path.startsWith(".")) return { spec, local: true, target: resolveFile(repo, join(dirname(file), path)) }
	const [, name, sub] = /^@pp\/([\w-]+)(\/.*)?$/.exec(path) ?? []
	if (name === undefined) return { spec, local: spec.startsWith("@pp/") }
	return { spec, local: true, target: exportOf(repo, name, sub ?? "") }
}

const scanners = { ts: new Bun.Transpiler({ loader: "ts" }), tsx: new Bun.Transpiler({ loader: "tsx" }) }
const edgeCache = new WeakMap<Repo, Map<string, Edge[]>>()

/** Every specifier the TypeScript source `file` loads. */
export function edgesOf(repo: Repo, file: string): Edge[] {
	const cache = edgeCache.get(repo) ?? new Map<string, Edge[]>()
	edgeCache.set(repo, cache)
	const cached = cache.get(file)
	if (cached !== undefined) return cached
	const code = repo.read(file).replace(/^#!.*/, "")
	const scanner = file.endsWith(".tsx") ? scanners.tsx : scanners.ts
	const edges = scanner.scanImports(code).map(({ path }) => edgeOf(repo, file, path))
	cache.set(file, edges)
	return edges
}

/** Every repo file the non-test sources under `dir` (with its trailing slash) load, transitively, `dir`'s own included. */
export function reached(repo: Repo, dir: string): Set<string> {
	const queue = repo.sources.filter((f) => f.startsWith(dir) && !TEST.test(f))
	const seen = new Set<string>()
	for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
		if (seen.has(file)) continue
		seen.add(file)
		if (SOURCE.test(file)) queue.push(...edgesOf(repo, file).flatMap((e) => e.target ?? []))
	}
	return seen
}

/** Each relative or `@pp/*` import of `files` the walk cannot follow, so whatever it loads went unchecked. */
export function unresolvedEdges(repo: Repo, files: Iterable<string>): string[] {
	return [...files]
		.filter((f) => SOURCE.test(f))
		.flatMap((file) =>
			edgesOf(repo, file)
				.filter((e) => e.local && e.target === undefined)
				.map(({ spec }) => `${file} imports ${spec}, which the walk cannot resolve`),
		)
}

export const namesWorkspace = (spec: string, name: string) => {
	const path = bareSpec(spec)
	return path === `@pp/${name}` || path.startsWith(`@pp/${name}/`)
}

/**
 * The package a dependency of the manifest in `fromDir` installs: the workspace a protocol's path lands in, with or
 * without a leading `./` (`workspace:../x`, `file:packages/x`, `link:`), the scoped or workspace name a protocol alias
 * gives (`workspace:@pp/x`, `npm:@pp/x@1`, Bun's `link:<name>`), the normalized path of any other `file:` or `link:`
 * value or `./` path, else the dependency's own key (a version, `workspace:*`, `catalog:`).
 */
export function dependencyTarget(repo: Repo, fromDir: string, key: string, value: string): string {
	const [, protocol, rest] = /^([a-z]+):(.*)$/.exec(value) ?? []
	if (protocol === undefined || rest === undefined || rest === "") return key
	const dir = posix.normalize(posix.join(fromDir, rest)).replace(/\/$/, "")
	if (repo.workspaces.includes(dir)) return repo.manifest(dir).name ?? dir
	const named = /^((?:@[^@/]+\/)?[^@]+)/.exec(rest)?.[1]
	if (named !== undefined && (named.startsWith("@") || repo.workspaces.some((d) => repo.manifest(d).name === named))) return named
	return protocol === "file" || protocol === "link" || /^[./]/.test(rest) ? dir : key
}

/** The working tree: tracked and untracked-not-ignored sources, read from disk. */
export function liveRepo(): Repo {
	const ls = Bun.spawnSync(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "packages", "apps", "scripts"], {
		cwd: ROOT,
	})
	const texts = new Map<string, string>()
	const manifests = new Map<string, Manifest>()
	return {
		sources: ls.stdout
			.toString()
			.split("\0")
			.filter((f) => SOURCE.test(f) && !f.includes("node_modules/") && existsSync(join(ROOT, f))),
		workspaces: [...new Bun.Glob("{packages,apps}/*/package.json").scanSync({ cwd: ROOT })].map((m) => dirname(m)).sort(),
		read: (path) => {
			if (!texts.has(path)) texts.set(path, readFileSync(join(ROOT, path), "utf8"))
			return texts.get(path) as string
		},
		isFile: (path) => existsSync(join(ROOT, path)) && statSync(join(ROOT, path)).isFile(),
		manifest: (dir) => {
			if (!manifests.has(dir)) manifests.set(dir, JSON.parse(readFileSync(join(ROOT, dir, "package.json"), "utf8")))
			return manifests.get(dir) as Manifest
		},
	}
}

/** A repository of exactly the given files; each `<dir>/package.json` makes `<dir>` a workspace, `package.json` is the root. */
export function fakeRepo(files: Record<string, string>): Repo {
	return {
		sources: Object.keys(files).filter((f) => SOURCE.test(f)),
		workspaces: Object.keys(files)
			.filter((f) => f.endsWith("/package.json"))
			.map((m) => dirname(m)),
		read: (path) => files[path] ?? "",
		isFile: (path) => path in files,
		manifest: (dir) => JSON.parse(files[posix.join(dir, "package.json")] ?? "{}"),
	}
}
