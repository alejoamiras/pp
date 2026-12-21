import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { basename, dirname, join, posix, relative } from "node:path"

/**
 * The static import graph the fence tests walk. An edge is a specifier Bun's scan reports (static, `require` and literal
 * `import()`; type-only imports load nothing and are dropped); a relative one is followed by TypeScript's extension and
 * index rules, an `@pp/*` one by its workspace's export under Bun, and either one the walk cannot follow is unresolved,
 * which a fence reports rather than skips. A target is the file Bun loads, named by its real path, so every spelling of
 * one file compares equal: links on the way, a climb above the root, and a file name in another case. Not followed: a computed `import()`, `createRequire(...)(...)`, a
 * `new Worker(new URL(..., import.meta.url))` entry, a spawned script, a file read by path, and the imports of a `.js`
 * or `.mjs` source, which the walk can reach but never scans.
 */
const ROOT = join(import.meta.dir, "..", "..")
const REAL_ROOT = realpathSync(ROOT)
export const SOURCE = /\.(ts|tsx|mts)$/
/** Tests and tool configs: neither ships in a package's runtime. */
export const TEST = /\.(test|spec)\.(tsx?|mts)$|\.config\.m?ts$/
/** A file whose settings can point a specifier at another file: a TypeScript, Bun, Vite or Vitest config. */
export const CONFIG = /(^|\/)(tsconfig[^/]*\.json|jsconfig[^/]*\.json|bunfig\.toml|vitest\.base\.ts|[^/]*\.config\.m?[jt]s)$/
export const DEP_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const
/** The conditions a Bun process matches; an exports object takes the first of its keys among them, so key order decides. */
const CONDITIONS = new Set(["bun", "node", "import", "default"])
const EXTENSIONS = ["ts", "tsx", "mts"]

export type Manifest = { name?: string; exports?: unknown } & Partial<Record<(typeof DEP_SECTIONS)[number], Record<string, string>>>

/** The slice of the repository a fence reads; unit cases pass a fake one. */
export interface Repo {
	/** Every TypeScript source under `packages/`, `apps/` and `scripts/`, repository-relative. */
	sources: string[]
	/** Every config file `CONFIG` matches, anywhere in the repository, repository-relative. */
	configs: string[]
	/** Every workspace directory, `packages/<name>` or `apps/<name>`. */
	workspaces: string[]
	read(path: string): string
	/**
	 * The file Bun loads at `path`, repository-relative with every link on the way followed, or undefined when there is
	 * none. Bun matches a file's own name in any case, but not its directories' names, even on a case-sensitive disk.
	 */
	fileAt(path: string): string | undefined
	/** The manifest in `dir`; `"."` is the root's. */
	manifest(dir: string): Manifest
}

/** A specifier a file loads; `local` when it is relative or `@pp/*`, with the repo file it resolves to if the walk can tell. */
export type Edge = { spec: string; local: boolean; target?: string }

/**
 * The file a relative import of `spelled` loads: the path, then the path with each extension, then its directory's
 * index. A JavaScript extension is swapped for each TypeScript one. A trailing slash asks for a directory, so Bun
 * appends no extension, though it still loads a file the path names and still makes that swap.
 */
function resolveFile(repo: Repo, spelled: string, directory: boolean): string | undefined {
	const base = spelled.replace(/\/+$/, "")
	const stem = base.replace(/\.(m?js|jsx)$/, "")
	const extended = directory && stem === base ? [] : EXTENSIONS.map((e) => `${stem}.${e}`)
	const index = EXTENSIONS.map((e) => join(base, `index.${e}`))
	for (const candidate of [base, ...extended, ...index]) {
		const file = repo.fileAt(candidate)
		if (file !== undefined) return file
	}
	return undefined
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
	return target === undefined ? undefined : repo.fileAt(join(dir, target))
}

/** A relative or `@pp/*` specifier without the `?query` or `#hash` Bun accepts on it: both load the same file. */
export const bareSpec = (spec: string) => (spec.startsWith(".") || spec.startsWith("@pp/") ? spec.replace(/[?#].*$/, "") : spec)

function edgeOf(repo: Repo, file: string, spec: string): Edge {
	const path = bareSpec(spec)
	if (path.startsWith(".")) return { spec, local: true, target: resolveFile(repo, join(dirname(file), path), path.endsWith("/")) }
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

/**
 * Every repo file the sources under `dir` (with its trailing slash) load, transitively, `dir`'s own included. Its tests
 * and tool configs start the walk only with `tests`. A file in `stopAt` counts as loaded, but the walk does not follow
 * its imports.
 */
export function reached(repo: Repo, dir: string, o: { tests?: boolean; stopAt?: readonly string[] } = {}): Set<string> {
	const queue = repo.sources.filter((f) => f.startsWith(dir) && (o.tests === true || !TEST.test(f)))
	const seen = new Set<string>()
	for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
		if (seen.has(file)) continue
		seen.add(file)
		if (SOURCE.test(file) && !o.stopAt?.includes(file)) queue.push(...edgesOf(repo, file).flatMap((e) => e.target ?? []))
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

const isFileOnDisk = (path: string) => existsSync(path) && statSync(path).isFile()
const entries = new Map<string, string[]>()

/** The file in `dir` whose name is `name` in another case, as Bun matches it. */
function caseVariant(dir: string, name: string): string | undefined {
	if (!entries.has(dir)) entries.set(dir, existsSync(dir) && statSync(dir).isDirectory() ? readdirSync(dir) : [])
	const entry = entries.get(dir)?.find((e) => e.toLowerCase() === name.toLowerCase() && isFileOnDisk(join(dir, e)))
	return entry === undefined ? undefined : join(dir, entry)
}

/** The working tree: tracked and untracked-not-ignored sources, read from disk. */
export function liveRepo(): Repo {
	const ls = Bun.spawnSync(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: ROOT })
	const files = ls.stdout
		.toString()
		.split("\0")
		.filter((f) => f !== "" && !f.includes("node_modules/") && existsSync(join(ROOT, f)))
	const texts = new Map<string, string>()
	const manifests = new Map<string, Manifest>()
	return {
		sources: files.filter((f) => SOURCE.test(f) && /^(packages|apps|scripts)\//.test(f)),
		configs: files.filter((f) => CONFIG.test(f)),
		workspaces: [...new Bun.Glob("{packages,apps}/*/package.json").scanSync({ cwd: ROOT })].map((m) => dirname(m)).sort(),
		read: (path) => {
			if (!texts.has(path)) texts.set(path, readFileSync(join(ROOT, path), "utf8"))
			return texts.get(path) as string
		},
		fileAt: (path) => {
			const full = join(ROOT, path)
			const found = isFileOnDisk(full) ? full : caseVariant(dirname(full), basename(full))
			return found === undefined ? undefined : relative(REAL_ROOT, realpathSync(found))
		},
		manifest: (dir) => {
			if (!manifests.has(dir)) manifests.set(dir, JSON.parse(readFileSync(join(ROOT, dir, "package.json"), "utf8")))
			return manifests.get(dir) as Manifest
		},
	}
}

/**
 * A repository of exactly the given files; each `<dir>/package.json` makes `<dir>` a workspace, `package.json` is the root.
 * `links` maps a path to the path it links to, a file or a directory.
 */
export function fakeRepo(files: Record<string, string>, links: Record<string, string> = {}): Repo {
	/** `path` with each link on the way replaced by its target, as the file system follows it. */
	const follow = (path: string): string => {
		let p = posix.normalize(path)
		for (let hops = 0; hops < 8; hops++) {
			const link = Object.keys(links).find((l) => p === l || p.startsWith(`${l}/`))
			if (link === undefined) break
			p = posix.normalize(posix.join(links[link] as string, p.slice(link.length)))
		}
		return p
	}
	const fileAt = (path: string): string | undefined => {
		const p = follow(path)
		if (p in files) return p
		const [dir, name] = [posix.dirname(p), posix.basename(p).toLowerCase()]
		return Object.keys(files).find((f) => posix.dirname(f) === dir && posix.basename(f).toLowerCase() === name)
	}
	return {
		sources: Object.keys(files).filter((f) => SOURCE.test(f)),
		configs: Object.keys(files).filter((f) => CONFIG.test(f)),
		workspaces: Object.keys(files)
			.filter((f) => f.endsWith("/package.json"))
			.map((m) => dirname(m)),
		read: (path) => files[fileAt(path) ?? path] ?? "",
		fileAt,
		manifest: (dir) => JSON.parse(files[posix.join(dir, "package.json")] ?? "{}"),
	}
}
