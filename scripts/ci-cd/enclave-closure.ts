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
 * The loads the image's own sources make at run time past what a bundler follows, by file, as `runtimeLoads` reads
 * them. Each new one joins this list in its own change; a `require` target must be a package no PRUNED entry covers,
 * and a `url` target a source the image runs.
 */
export const RUNTIME_LOADS: Readonly<Record<string, readonly string[]>> = {
	"packages/tee-enclave/src/libsecp256k1-signer.ts": ["require secp256k1/bindings.js"],
	"packages/tee-enclave/src/worker-pool.ts": ["url ./worker-entry.ts"],
}

/** A quoted string, whose parentheses do not count, or a parenthesis. */
const TOKEN = /(["'`])(?:\\.|(?!\1)[^\\])*\1|[()]/g

/** The text between the parenthesis that opens at `open` and the one that closes it. */
function argumentsAt(source: string, open: number): string {
	let depth = 0
	for (const m of source.slice(open).matchAll(TOKEN)) {
		if (m[0] === "(") depth++
		else if (m[0] === ")" && --depth === 0) return source.slice(open + 1, open + (m.index as number))
	}
	return source.slice(open + 1)
}

const STRING = /^\s*(["'])([^"'\n]*)\1\s*$/

/** The load one call that `opener` starts makes, as `runtimeLoads` names it, or undefined for none. */
function loadOf(opener: string, args: string): string | undefined {
	if (opener === "new URL(") {
		const base = args.lastIndexOf(",")
		if (base === -1 || args.slice(base + 1).trim() !== "import.meta.url") return undefined
		const url = STRING.exec(args.slice(0, base))?.[2]
		return url === undefined ? "computed" : `url ${url}`
	}
	const target = STRING.exec(args)?.[2]
	if (target === undefined) return "computed"
	return opener === "import(" || opener === "require(" ? undefined : `require ${target}`
}

/**
 * How a mention of the loader `name` at `at` in `js` reads: `unrecognized <name>` unless it is a call that
 * `runtimeLoads` reads, or the definition of a `createRequire` result. A loader passed on, aliased or reached through
 * an object loads a target this cannot establish.
 */
function mentionOf(js: string, at: number, name: string, loaders: readonly string[]): string | undefined {
	const after = js.slice(at + name.length)
	const called = after.startsWith("(")
	const read =
		name === "createRequire"
			? called
			: loaders.includes(name)
				? called || after.startsWith(" = createRequire(")
				: name === "require" && called && js[at - 1] !== "."
	return read ? undefined : `unrecognized ${name}`
}

const transpiler = new Bun.Transpiler({ loader: "ts" })

/**
 * What `source` loads at run time that a bundler does not follow, in source order: `require <target>` for each call of
 * a function `createRequire` made, `url <target>` for each `new URL(<target>, import.meta.url)`, `computed` for one of
 * those, a `require` or an `import()` whose target is not a string literal, and `unrecognized <name>` for any other
 * mention of `createRequire`, `require`, `dlopen` or a function `createRequire` made. It reads the source as Bun
 * transpiles it, so comments, types and import declarations do not count; a literal `require` or `import()` is the
 * bundler's to follow.
 */
export function runtimeLoads(source: string): string[] {
	const js = transpiler.transformSync(source).replace(/^import [^;]*;$/gm, "")
	const loaders = [...js.matchAll(/\b(\w+) = createRequire\(/g)].map((m) => m[1] as string)
	const opener = [
		"createRequire\\([^()]*\\)\\(",
		...loaders.map((n) => `\\b${n}\\(`),
		"\\bimport\\(",
		"(?<![\\w.])require\\(",
		"\\bnew URL\\(",
	]
	const calls = [...js.matchAll(new RegExp(opener.join("|"), "g"))].flatMap((m) => {
		const load = loadOf(m[0], argumentsAt(js, (m.index as number) + m[0].length - 1))
		return load === undefined ? [] : [[m.index as number, load] as const]
	})
	const names = new RegExp(`\\b(?:${["createRequire", "require", "dlopen", ...loaders].join("|")})\\b`, "g")
	const mentions = [...js.matchAll(names)].flatMap((m) => {
		const mention = mentionOf(js, m.index as number, m[0], loaders)
		return mention === undefined ? [] : [[m.index as number, mention] as const]
	})
	return [...calls, ...mentions].sort(([a], [b]) => a - b).map(([, load]) => load)
}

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
