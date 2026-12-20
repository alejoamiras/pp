import { dirname, join } from "node:path"
import { type LockDeps, type ResolvedLock, resolveKey, runtimeDeps } from "./lockfile"

/**
 * The only bridge-spec files the policy's sources may load, so the only code outside the two packages an enclave
 * image holds: the wire hashes a settle is checked against, and what they import. Each new file widens the enclave's
 * code, so it joins this list in its own change, and the Dockerfile copies each one by name.
 */
export const SPEC_FILES = [
	"packages/bridge-spec/src/aztec/asp-record.ts",
	"packages/bridge-spec/src/aztec/da.ts",
	"packages/bridge-spec/src/aztec/link.ts",
	"packages/bridge-spec/src/aztec/notes.ts",
	"packages/bridge-spec/src/aztec/register-hash.ts",
	"packages/bridge-spec/src/aztec/register-signer.ts",
	"packages/bridge-spec/src/aztec/validity.ts",
	"packages/bridge-spec/src/claim-secret.ts",
	"packages/bridge-spec/src/cosign.ts",
	"packages/bridge-spec/src/encode.ts",
	"packages/bridge-spec/src/fields.ts",
	"packages/bridge-spec/src/hash.ts",
	"packages/bridge-spec/src/lean-imt-path.ts",
	"packages/bridge-spec/src/note-commitment.ts",
	"packages/bridge-spec/src/spend-window.ts",
	"packages/bridge-spec/src/tags.ts",
]

/**
 * Packages the production install of `@pp/tee-enclave` brings in that no file the image runs loads
 * (`enclave/load-trace.txt`). The Dockerfile deletes their store entries and the links to them, so no path can reach
 * their code; a `/*` entry is a whole scope.
 */
export const PRUNED = ["@zk-kit/*", "ethers", "viem", "ws"]

/**
 * Every site in the image's own sources where a load the bundler does not follow can start, by file, as
 * `runtimeLoads` reads them. Each new one joins this list in its own change. A `require` target is a package path no
 * PRUNED entry covers, never a relative or absolute path; a `url` target is a source the image runs.
 */
export const RUNTIME_LOADS: Readonly<Record<string, readonly string[]>> = {
	"packages/tee-enclave/src/libsecp256k1-signer.ts": ["createRequire requireCjs", "require secp256k1/bindings.js"],
	"packages/tee-enclave/src/worker-pool.ts": ["url ./worker-entry.ts", "worker this.entry"],
}

/** A quoted string, whose brackets and commas do not count, or a bracket or a comma. */
const TOKEN = /(["'`])(?:\\.|(?!\1)[^\\])*\1|[()[\]{},]/g

/** The text between the parenthesis that opens at `open` and the one that closes it. */
function argumentsAt(source: string, open: number): string {
	let depth = 0
	for (const m of source.slice(open).matchAll(TOKEN)) {
		if ("([{".includes(m[0])) depth++
		else if (")]}".includes(m[0]) && --depth === 0) return source.slice(open + 1, open + (m.index as number))
	}
	return source.slice(open + 1)
}

/** `args` split at its top-level commas, each part trimmed. */
function splitArguments(args: string): string[] {
	const parts: string[] = []
	let depth = 0
	let from = 0
	for (const m of args.matchAll(TOKEN)) {
		if ("([{".includes(m[0])) depth++
		else if (")]}".includes(m[0])) depth--
		else if (m[0] === "," && depth === 0) {
			parts.push(args.slice(from, m.index))
			from = (m.index as number) + 1
		}
	}
	return [...parts, args.slice(from)].map((p) => p.trim())
}

const STRING = /^(["'])([^"'\n]*)\1$/

/** Where a token can start a load the bundler does not follow, or reach a function that does. */
const LOADER =
	/\bcreateRequire\b|\brequire\b|\bimport\s*\(|\bimport\.meta\.(?:require|resolve)\b|\bdlopen\b|\bresolveSync\b|\bBun\s*(?:\.\s*|\[\s*["'`])resolve\b|\b_resolveFilename\b|\bfork\b|\bWorker\b|\bURL\b/g

/** The arguments of the call that follows `at`, or undefined when no call follows. */
function callAfter(js: string, at: number): string[] | undefined {
	const open = js.slice(at).search(/\S/) + at
	return js[open] === "(" ? splitArguments(argumentsAt(js, open)) : undefined
}

/**
 * A whole line of Bun's printed output that only binds or re-exports names: `import` of a default, a namespace or a
 * name list from a module, `export *` from a module, or an export list. Nothing in one can run a load.
 */
const DECLARATION =
	/^(?:import\s+(?:[\w$]+\s*,\s*)?(?:\*\s*as\s+[\w$]+|\{[\w$\s,]*\})\s*from\s*"[^"\n]*"|import\s+[\w$]+\s+from\s*"[^"\n]*"|export\s*\*(?:\s*as\s+[\w$]+)?\s*from\s*"[^"\n]*"|export\s*\{[\w$\s,]*\}(?:\s*from\s*"[^"\n]*")?);$/

/** Whether `at` lies on a DECLARATION line. */
function inDeclaration(js: string, at: number): boolean {
	const next = js.indexOf("\n", at)
	return DECLARATION.test(js.slice(js.lastIndexOf("\n", at) + 1, next === -1 ? undefined : next))
}

/** How a `URL` call reads: a load only when it resolves against `import.meta.url`. */
function urlSite(args: string[] | undefined): string | undefined {
	if (args === undefined) return "unrecognized URL"
	if (!args.slice(1).includes("import.meta.url")) return undefined
	const url = STRING.exec(args[0] ?? "")?.[2]
	return url === undefined ? "unrecognized URL" : `url ${url}`
}

/** How `createRequire` at `at` reads: only a line `const <name> = createRequire(import.meta.url)`, never exported, names a site. */
function createRequireSite(js: string, at: number): string {
	const bound = /^(?:const|let|var) (\w+) = $/.exec(js.slice(js.lastIndexOf("\n", at) + 1, at))?.[1]
	const plain = /^createRequire\(import\.meta\.url\)(?!\s*\()/.test(js.slice(at))
	return bound !== undefined && plain ? `createRequire ${bound}` : "unrecognized createRequire"
}

/** How the occurrence of `token` at `at` reads, as `runtimeLoads` names it. */
function siteOf(js: string, at: number, token: string): string | undefined {
	const end = at + token.length
	if (inDeclaration(js, at)) return /^\s+as\b/.test(js.slice(end)) ? `unrecognized ${token}` : undefined
	if (token === "createRequire") return createRequireSite(js, at)
	const args = callAfter(js, end)
	if (token === "URL") return urlSite(args)
	if (token === "Worker") return args === undefined ? "unrecognized Worker" : `worker ${args[0] ?? ""}`
	return `unrecognized ${token.replace(/\s+/g, "").replace(/\[["'`]/, ".")}`
}

/** How each mention of `name`, a function `createRequire` made, reads: its definition is read with it. */
function mentionsOf(js: string, name: string): [number, string][] {
	return [...js.matchAll(new RegExp(`\\b${name}\\b`, "g"))].flatMap((m) => {
		const at = m.index as number
		if (js.startsWith(" = createRequire(", at + name.length)) return []
		const target = STRING.exec(callAfter(js, at + name.length)?.join(",") ?? "")?.[2]
		return [[at, target === undefined ? `unrecognized ${name}` : `require ${target}`]]
	})
}

const transpiler = new Bun.Transpiler({ loader: "ts" })

/**
 * Every site in `source` where a load the bundler does not follow can start, in source order, read from the source
 * as Bun transpiles it (comments and types gone): `createRequire <name>` for a line `const <name> =
 * createRequire(import.meta.url)`, `require <target>` for a call of that function on a string literal, `url
 * <target>` for a `URL(<string>, import.meta.url)`, `worker <argument>` for a `Worker(...)`, and `unrecognized
 * <token>` for any other match of LOADER or mention of such a function, a string's included. On a DECLARATION line a
 * name brought in under its own name does not count; a renamed one does.
 */
export function runtimeLoads(source: string): string[] {
	const js = transpiler.transformSync(source)
	const sites = [...js.matchAll(LOADER)].flatMap((m) => {
		const site = siteOf(js, m.index as number, m[0])
		return site === undefined ? [] : [[m.index as number, site] as [number, string]]
	})
	const named = sites.flatMap(([, site]) => (site.startsWith("createRequire ") ? [site.slice(14)] : []))
	return [...sites, ...named.flatMap((name) => mentionsOf(js, name))].sort(([a], [b]) => a - b).map(([, site]) => site)
}

/** The entries of `pinned` this module refuses as listed sites; `runs` says whether a repository file is a source the image runs. */
export function unsafeSites(pinned: Readonly<Record<string, readonly string[]>>, runs: (file: string) => boolean): string[] {
	return Object.entries(pinned).flatMap(([file, sites]) =>
		sites
			.filter((site) => {
				const [kind = "", target = ""] = site.split(/ (.*)/s)
				if (kind === "require") return /^[./]/.test(target) || isPruned(packageOf(target))
				if (kind === "url") return !runs(join(dirname(file), target))
				return kind !== "createRequire" && kind !== "worker"
			})
			.map((site) => `${file}: ${site}`),
	)
}

/** The package a bare specifier names. */
export const packageOf = (spec: string) =>
	spec
		.split("/")
		.slice(0, spec.startsWith("@") ? 2 : 1)
		.join("/")

/**
 * Whether the enclave image keeps the repository file `file` among the sources it runs: the Dockerfile deletes every
 * test file and the enclave's `src/testing`, and nothing else.
 */
export const imageKeeps = (file: string) => !file.endsWith(".test.ts") && !file.startsWith("packages/tee-enclave/src/testing/")

/** Whether the PRUNED entry `entry` covers the package `name`. */
export const prunes = (entry: string, name: string) => (entry.endsWith("/*") ? name.startsWith(entry.slice(0, -1)) : name === entry)

export const isPruned = (name: string) => PRUNED.some((entry) => prunes(entry, name))

/** The store-directory globs (`/app/node_modules/.bun`) of `PRUNED`, in its order. */
export const prunedGlobs = () => PRUNED.map((p) => (p.endsWith("/*") ? `${p.slice(0, -2)}+*` : `${p}@*`))

/** A store directory's `name@version`: the scope's `+` back to `/`, the peer-set hash dropped. */
export function storeIdentity(dir: string): string {
	return (dir.startsWith("@") ? dir.replace("+", "/") : dir).replace(/\+[0-9a-f]{16}$/, "")
}

type WorkspaceLock = ResolvedLock & { workspaces: Record<string, LockDeps & { name?: string }> }

/**
 * Every `name@version` the lockfile resolves for the workspace at `dir` over runtime edges (dependencies, optional
 * and peer dependencies), through the workspaces it depends on. Optional packages for other platforms are included,
 * so the set bounds an install from above.
 */
export function productionClosure(lock: WorkspaceLock, dir: string): Set<string> {
	const reached = new Set<string>()
	const seen = new Set<string>()
	const stack: [string, string][] = []
	const enter = (from: string, deps: LockDeps | undefined) => {
		for (const dep of runtimeDeps(deps)) stack.push([from, dep])
	}
	enter(lock.workspaces[dir]?.name ?? dir, lock.workspaces[dir])
	for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
		const key = resolveKey(lock, ...next)
		if (key === undefined || seen.has(key)) continue
		seen.add(key)
		const [id, , meta] = lock.packages[key]!
		const workspace = /@workspace:(.+)$/.exec(id)?.[1]
		if (workspace === undefined) reached.add(id)
		enter(key, workspace === undefined ? meta : lock.workspaces[workspace])
	}
	return reached
}
