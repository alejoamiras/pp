import { readdirSync, readFileSync, realpathSync } from "node:fs"
import { createRequire } from "node:module"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import type { ContractArtifact } from "@aztec-labs/aztec.js/abi"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { resolvePackageRoot } from "@nulo-sh/resolve-asset"
import type { Logger, Plugin, Rolldown } from "vite"
import { HEADER_FILE, parseHeaderFile, type SecurityHeaders, securityHeaders } from "./headers.ts"
import type { PublicTarget } from "./target.ts"

/** The global a fixture build installs; a stack bundle that names it ships fixture code. */
export const FIXTURE_MARKER = "__ppFixtures"
/** Printed by a guard that ran and passed; `check:stack-build` requires it, so a disabled guard fails. */
export const GUARD_PASSED = "stack-build guard passed"

/** Writes the target's header set into the output, beside `index.html`. */
export function emitSecurityHeaders(target: PublicTarget): Plugin {
	return {
		name: "pp:security-headers",
		apply: "build",
		generateBundle() {
			this.emitFile({ type: "asset", fileName: HEADER_FILE, source: `${JSON.stringify(securityHeaders(target), null, "\t")}\n` })
		},
	}
}

export const TARGET_FILE = "target.json"

/** Writes the target `define` inlines, so a server can check that a build is the one it was asked to serve. */
export function emitTarget(target: PublicTarget): Plugin {
	return {
		name: "pp:target",
		apply: "build",
		generateBundle() {
			this.emitFile({ type: "asset", fileName: TARGET_FILE, source: `${JSON.stringify(target, null, "\t")}\n` })
		},
	}
}

/**
 * Serves `<outDir>/security-headers.json` on every preview response. The file is read once at startup
 * and a missing or invalid one stops preview from starting: a server without the policy must not
 * answer at all. The middleware is registered directly, not as a returned post hook, so it runs
 * before Vite's static and SPA-fallback handlers.
 */
export function previewSecurityHeaders(): Plugin {
	return {
		name: "pp:preview-security-headers",
		configurePreviewServer(server) {
			const file = join(resolve(server.config.root, server.config.build.outDir), HEADER_FILE)
			let text: string
			try {
				text = readFileSync(file, "utf8")
			} catch {
				throw new Error(`preview: ${file} is missing; serve only a build this config produced`)
			}
			const headers: SecurityHeaders = parseHeaderFile(text)
			server.middlewares.use((_req, res, next) => {
				for (const [name, value] of Object.entries(headers)) res.setHeader(name, value)
				next()
			})
		},
	}
}

/**
 * nodePolyfills aliases each Node builtin by prefix, so pool-client's `buffer/index.js` (its explicit
 * pick of the npm package) becomes a path inside the shim's file, and worker bundles get those aliases
 * without the plugin's resolver that would repair them. A plugin's aliases outrank the config's, and
 * a later plugin's outrank an earlier one's, so this goes after nodePolyfills.
 */
export function bufferSubpathAlias(shim: string): Plugin {
	return { name: "pp:buffer-subpath-alias", config: () => ({ resolve: { alias: [{ find: /^buffer\/index\.js$/, replacement: shim }] } }) }
}

export interface BundleFile {
	fileName: string
	text: string
}

/** What makes a stack bundle unshippable: fixture modules in its graph, or files naming the marker. */
export function fixtureLeaks(moduleIds: Iterable<string>, files: Iterable<BundleFile>, fixturesDir: string): string[] {
	const prefix = fixturesDir.endsWith(sep) ? fixturesDir : `${fixturesDir}${sep}`
	const leaks: string[] = []
	for (const id of moduleIds) if (id.replace(/^\0/, "").startsWith(prefix)) leaks.push(`module ${id}`)
	for (const f of files) if (f.text.includes(FIXTURE_MARKER)) leaks.push(`${f.fileName} names ${FIXTURE_MARKER}`)
	return leaks
}

/** What the guard reads of an output chunk. */
export interface ChunkView {
	fileName: string
	isEntry: boolean
	facadeModuleId: string | null
	imports: readonly string[]
	moduleIds: readonly string[]
}

const CONTRACT_ARTIFACTS = /[\\/]@aztec-labs[\\/]noir-contracts\.js[\\/]/
/** bridge-core derives the fee payer's address from this artifact when a session opens. */
const SESSION_ONLY =
	/[\\/]@aztec-labs[\\/]noir-contracts\.js[\\/](dest[\\/]SponsoredFPC\.js|artifacts[\\/]sponsored_fpc_contract-SponsoredFPC\.json)$/
/** The target's own derivation of the same address, which the page receives as a constant. */
const BUILD_DERIVATION = /[\\/]src[\\/]build[\\/]sponsored-fpc\.ts$/
/** The stack's own packages: the build reads the demo sender's address from them, and the page carries only that. */
const STACK_PACKAGES = /[\\/](packages[\\/]|@pp[\\/])(local-stack|pp-env)[\\/]/

const bare = (id: string): string => id.replace(/^\0/, "")

/** The chunks a page loads before any dynamic import: the entries and their static imports, transitively. */
function initialChunks(chunks: readonly ChunkView[]): Set<string> {
	const byName = new Map(chunks.map((c) => [c.fileName, c]))
	const seen = new Set<string>()
	const queue = chunks.filter((c) => c.isEntry).map((c) => c.fileName)
	for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
		if (seen.has(name)) continue
		seen.add(name)
		queue.push(...(byName.get(name)?.imports ?? []))
	}
	return seen
}

/**
 * Build-time-only code in a stack bundle. The derivation, the stack's own packages and every contract
 * artifact are refused anywhere in the module graph (reachable code, even if tree-shaken, means an import path exists),
 * except the SponsoredFPC artifact, which may sit only in the chunk `sessionEntry` heads and only
 * while no entry reaches that chunk statically: the page then fetches it at sign-in, never at load.
 */
export function buildOnlyLeaks(moduleIds: Iterable<string>, chunks: readonly ChunkView[], sessionEntry: string): string[] {
	const refused = (id: string) =>
		BUILD_DERIVATION.test(id) || STACK_PACKAGES.test(id) || (CONTRACT_ARTIFACTS.test(id) && !SESSION_ONLY.test(id))
	const leaks = [...moduleIds].filter((id) => refused(bare(id))).map((id) => `module ${id}`)
	const initial = initialChunks(chunks)
	for (const c of chunks) {
		if (c.facadeModuleId === sessionEntry && !initial.has(c.fileName)) continue
		for (const id of c.moduleIds) if (SESSION_ONLY.test(bare(id))) leaks.push(`${c.fileName} holds ${id}`)
	}
	return leaks
}

const BB_JS = /[\\/]@aztec-foundation[\\/]bb\.js[\\/]/
/** Starts Barretenberg in a top-level await on import, and keeps a failed start until the page reloads. */
const CRYPTO_SYNC = /[\\/]@aztec-labs[\\/]foundation[\\/]dest[\\/]crypto[\\/]sync[\\/]/
/** bridge-spec's entry points that run on Barretenberg; its root runs on none and ships with the page. */
const SPEC_ON_BARRETENBERG = /[\\/](packages|@pp)[\\/]bridge-spec[\\/]src[\\/](note-commitment|birth|claim-secret|aztec[\\/][\w-]+)\.ts$/

/** Each module's static imports, as the bundler's module info lists them; dynamic imports are not edges. */
export type StaticImports = ReadonlyMap<string, readonly string[]>

function staticGraph(imports: StaticImports, from: string): Set<string> {
	const seen = new Set<string>()
	const queue = [from]
	for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
		if (seen.has(id)) continue
		seen.add(id)
		queue.push(...(imports.get(id) ?? []))
	}
	return seen
}

/**
 * Barretenberg a page loads before it needs it: bb.js, `crypto/sync` or a bridge-spec entry point that
 * runs on Barretenberg in a chunk the page loads at start, and `crypto/sync` anywhere in the request
 * adapter's static imports, where its top-level await would hold every request read on Barretenberg's
 * start. A request adapter missing from the graph is reported too, so a rename cannot pass unchecked.
 */
export function barretenbergLeaks(chunks: readonly ChunkView[], imports: StaticImports, requestAdapter: string): string[] {
	const atLoad = (id: string) => BB_JS.test(id) || CRYPTO_SYNC.test(id) || SPEC_ON_BARRETENBERG.test(id)
	const initial = initialChunks(chunks)
	const leaks: string[] = []
	for (const c of chunks) {
		if (!initial.has(c.fileName)) continue
		for (const id of c.moduleIds) if (atLoad(bare(id))) leaks.push(`${c.fileName} holds ${id}`)
	}
	if (!imports.has(requestAdapter)) return [...leaks, `${requestAdapter} is not in the module graph`]
	for (const id of staticGraph(imports, requestAdapter))
		if (CRYPTO_SYNC.test(bare(id))) leaks.push(`${requestAdapter} imports ${id} statically`)
	return leaks
}

function chunkViews(bundle: Rolldown.OutputBundle): ChunkView[] {
	return Object.values(bundle).flatMap((c) =>
		c.type === "chunk"
			? [{ fileName: c.fileName, isEntry: c.isEntry, facadeModuleId: c.facadeModuleId, imports: c.imports, moduleIds: c.moduleIds }]
			: [],
	)
}

/** Every file under `dir`, named relative to it with `/` separators. */
function readOutput(dir: string): BundleFile[] {
	return readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((e) => e.isFile())
		.map((e) => {
			const path = join(e.parentPath, e.name)
			return { fileName: relative(dir, path).split(sep).join("/"), text: readFileSync(path, "latin1") }
		})
}

/**
 * Fails a stack build whose module graph holds any file under `src/data/fixtures/` (reachable code,
 * even if tree-shaken, means an import path exists), whose bundle holds build-only code outside what
 * `buildOnlyLeaks` allows or Barretenberg where `barretenbergLeaks` refuses it, or whose written output
 * names the fixture marker. The output directory is read back rather than the bundle, because Vite
 * copies `public/` beside the bundle and the scan must cover everything that ships.
 */
export function stackBuildGuard(appRoot: string): Plugin {
	const fixturesDir = join(appRoot, "src", "data", "fixtures")
	const sessionEntry = join(appRoot, "src", "data", "adapters", "session.ts")
	const requestAdapter = join(appRoot, "src", "data", "adapters", "requests.ts")
	let logger: Logger | undefined
	let outDir = ""
	let ids: string[] = []
	let imports: StaticImports = new Map()
	let chunks: ChunkView[] = []
	return {
		name: "pp:stack-build-guard",
		apply: "build",
		configResolved(config) {
			logger = config.logger
			outDir = resolve(config.root, config.build.outDir)
		},
		generateBundle(_options, bundle) {
			ids = [...this.getModuleIds()]
			imports = new Map(ids.map((id) => [id, this.getModuleInfo(id)?.importedIds ?? []]))
			chunks = chunkViews(bundle)
		},
		writeBundle(options) {
			const files = readOutput(options.dir ?? outDir)
			const leaks = fixtureLeaks(ids, files, fixturesDir)
			if (leaks.length > 0) this.error(`stack build ships fixture code:\n  ${leaks.join("\n  ")}`)
			const buildOnly = buildOnlyLeaks(ids, chunks, sessionEntry)
			if (buildOnly.length > 0) this.error(`stack build ships build-time-only code:\n  ${buildOnly.join("\n  ")}`)
			const early = barretenbergLeaks(chunks, imports, requestAdapter)
			if (early.length > 0) this.error(`stack build loads Barretenberg before it is needed:\n  ${early.join("\n  ")}`)
			logger?.info(
				`${GUARD_PASSED}: ${ids.length} modules, ${chunks.length} chunks, ${files.length} files, no fixture module, no ${FIXTURE_MARKER}, no build-only code outside the session chunk, no Barretenberg at load or in the request adapter's static imports`,
			)
		},
	}
}

/** Printed by the seal guard once a page build and every worker in it passed; `check:stack-build` requires it. */
export const SEAL_GUARD_PASSED = "seal guard passed"

/** The files of `@pp/tee-seal` a build may hold, relative to its root: the half that seals requests and opens responses. */
export const SEAL_CLIENT_HALF: readonly string[] = ["src/index.ts", "src/envelope.ts"]

/** `@pp/tee-seal`'s real root, found from its own entry, which must be a client-half file. */
export function sealPackageRoot(): string {
	const from = import.meta.url
	const root = realpathSync(resolvePackageRoot("@pp/tee-seal", { from }))
	const entry = relative(root, realpathSync(createRequire(from).resolve("@pp/tee-seal")))
		.split(sep)
		.join("/")
	if (!SEAL_CLIENT_HALF.includes(entry)) throw new Error(`@pp/tee-seal's entry ${entry} is not one of ${SEAL_CLIENT_HALF.join(", ")}`)
	return root
}

function realPath(path: string): string {
	try {
		return realpathSync(path)
	} catch {
		return path
	}
}

/**
 * The paths in `paths` that name a file under `sealRoot` outside `SEAL_CLIENT_HALF`. A path's virtual prefix and
 * query are dropped and the rest passed through `real` first, so every spelling of one file (an alias, a link, a
 * query) is judged by where the file lives.
 */
export function sealLeaks(paths: Iterable<string>, sealRoot: string, real: (path: string) => string = (p) => p): string[] {
	return [...paths].filter((id) => {
		const rel = relative(sealRoot, real(bare(id).replace(/\?.*$/, "")))
		const outside = rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)
		return !outside && !SEAL_CLIENT_HALF.includes(rel.split(sep).join("/"))
	})
}

/**
 * Fails any build that holds a file of `@pp/tee-seal` outside its client half: in its module graph (reachable code,
 * even if tree-shaken, means an import path exists) or copied into its output as an asset (`new URL(…,
 * import.meta.url)`). A worker is a separate build the page's module list never shows, so `worker` goes in
 * `worker.plugins` and records the scripts it checked; `page` then refuses any built script in its bundle that no
 * worker guard checked, so a worker built without the guard fails too.
 */
export function sealGuard(sealRoot = sealPackageRoot()): { page: Plugin; worker: () => Plugin } {
	const realRoot = realPath(sealRoot)
	const checked = new Set<string>()
	const check = (ctx: Rolldown.PluginContext, bundle: Rolldown.OutputBundle, root: string) => {
		const assets = Object.values(bundle).filter((f) => f.type === "asset")
		const ids = [...ctx.getModuleIds()]
		const copies = assets.flatMap((a) => a.originalFileNames.map((n) => resolve(root, n)))
		const leaks = sealLeaks([...ids, ...copies], realRoot, realPath)
		if (leaks.length > 0) ctx.error(`the build holds @pp/tee-seal beyond its client half:\n  ${leaks.join("\n  ")}`)
		return { ids, assets }
	}
	const worker = (): Plugin => {
		let root = ""
		return {
			name: "pp:seal-guard-worker",
			apply: "build",
			configResolved(config) {
				root = config.root
			},
			generateBundle(_options, bundle) {
				check(this, bundle, root)
				for (const f of Object.values(bundle)) if (f.type === "chunk") checked.add(f.fileName)
			},
		}
	}
	let root = ""
	let logger: Logger | undefined
	const page: Plugin = {
		name: "pp:seal-guard",
		apply: "build",
		configResolved(config) {
			root = config.root
			logger = config.logger
		},
		generateBundle(_options, bundle) {
			const { ids, assets } = check(this, bundle, root)
			// A built worker script reaches the page's bundle as an asset with no source file of its own.
			const scripts = assets.filter((a) => a.originalFileNames.length === 0 && /\.m?js$/.test(a.fileName))
			const unchecked = scripts.filter((a) => !checked.has(a.fileName)).map((a) => a.fileName)
			if (unchecked.length > 0) this.error(`the seal guard did not check these worker scripts:\n  ${unchecked.join("\n  ")}`)
			logger?.info(
				`${SEAL_GUARD_PASSED} (page modules ${ids.length}, worker scripts ${scripts.length}, assets ${assets.length}): none of @pp/tee-seal beyond its client half`,
			)
		},
	}
	return { page, worker }
}

/**
 * The largest size measured to register, in Nulo 1.3.0: the token artifact as the wallet SDK serializes
 * it into a registration (`jsonStringify`), in bytes.
 */
export const LARGEST_REGISTERED_BYTES = 12_580_520

/** Each of `artifacts` whose registration would carry more than `limit` bytes of artifact, as `name: bytes`. */
export function oversizedRegistrations(artifacts: Readonly<Record<string, ContractArtifact>>, limit = LARGEST_REGISTERED_BYTES): string[] {
	return Object.entries(artifacts).flatMap(([name, a]) => {
		const bytes = Buffer.byteLength(jsonStringify(a))
		return bytes > limit ? [`${name}: ${bytes} bytes`] : []
	})
}

/** Fails any build in which an artifact the page registers is larger than the largest size measured to register. */
export function registrationSizeGuard(artifacts: Readonly<Record<string, ContractArtifact>>, limit = LARGEST_REGISTERED_BYTES): Plugin {
	return {
		name: "pp:registration-size",
		apply: "build",
		buildStart() {
			const over = oversizedRegistrations(artifacts, limit)
			if (over.length > 0)
				this.error(`a registered artifact exceeds the largest size measured to register (${limit} bytes):\n  ${over.join("\n  ")}`)
		},
	}
}
