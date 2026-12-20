import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import type { ContractArtifact } from "@aztec-labs/aztec.js/abi"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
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
 * copies `public/` beside the bundle and the scan must cover everything that ships. A worker is a
 * separate build: `worker` goes in `worker.plugins` and applies the fixture and build-only rules to
 * each worker's graph and bundle (Barretenberg is the page's rule alone, as the prover worker starts
 * it), and `page` refuses a worker or script that no worker half checked, as `sealGuard` does.
 */
export function stackBuildGuard(appRoot: string): { page: Plugin; worker: () => Plugin } {
	const fixturesDir = join(appRoot, "src", "data", "fixtures")
	const sessionEntry = join(appRoot, "src", "data", "adapters", "session.ts")
	const requestAdapter = join(appRoot, "src", "data", "adapters", "requests.ts")
	const checked = workerRecord()
	const worker = (): Plugin => ({
		name: "pp:stack-build-guard-worker",
		apply: "build",
		generateBundle: {
			order: "post",
			handler(_options, bundle) {
				const ids = [...this.getModuleIds()]
				const files = Object.values(bundle).map((f) => ({ fileName: f.fileName, text: outputText(f) }))
				const leaks = [...fixtureLeaks(ids, files, fixturesDir), ...buildOnlyLeaks(ids, chunkViews(bundle), sessionEntry)]
				if (leaks.length > 0) this.error(`a stack build's worker ships fixture or build-time-only code:\n  ${leaks.join("\n  ")}`)
				recordWorker(checked, bundle)
			},
		},
	})
	let logger: Logger | undefined
	let outDir = ""
	let ids: string[] = []
	let imports: StaticImports = new Map()
	let chunks: ChunkView[] = []
	const page: Plugin = {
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
		writeBundle(options, bundle) {
			const assets = Object.values(bundle).flatMap((f) => (f.type === "asset" ? [f] : []))
			const unchecked = uncheckedWorkers(ids, assets, checked)
			if (unchecked.length > 0)
				this.error(`the stack-build guard did not check these workers or scripts:\n  ${unchecked.join("\n  ")}`)
			const files = readOutput(options.dir ?? outDir)
			const leaks = fixtureLeaks(ids, files, fixturesDir)
			if (leaks.length > 0) this.error(`stack build ships fixture code:\n  ${leaks.join("\n  ")}`)
			const buildOnly = buildOnlyLeaks(ids, chunks, sessionEntry)
			if (buildOnly.length > 0) this.error(`stack build ships build-time-only code:\n  ${buildOnly.join("\n  ")}`)
			const early = barretenbergLeaks(chunks, imports, requestAdapter)
			if (early.length > 0) this.error(`stack build loads Barretenberg before it is needed:\n  ${early.join("\n  ")}`)
			const workers = assets.filter((a) => checked.chunks.has(a.fileName)).length
			logger?.info(
				`${GUARD_PASSED}: ${ids.length} modules, ${chunks.length} chunks, ${workers} worker scripts, ${files.length} files, no fixture module, no ${FIXTURE_MARKER}, no build-only code outside the session chunk, no Barretenberg at load or in the request adapter's static imports`,
			)
		},
	}
	return { page, worker }
}

/** Starts the seal guard's report; `sealGuardLine` reads the whole report back. */
export const SEAL_GUARD_PASSED = "seal guard passed"

/** The files of `@pp/tee-seal` a build may hold, relative to its root: the half that seals requests and opens responses. */
export const SEAL_CLIENT_HALF: readonly string[] = ["src/index.ts", "src/envelope.ts"]

const posix = (path: string): string => path.split(sep).join("/")

/** `@pp/tee-seal`'s real root: the nearest directory above its entry with a manifest, which must name the package. */
export function sealPackageRoot(): string {
	const entry = realpathSync(createRequire(import.meta.url).resolve("@pp/tee-seal"))
	for (let dir = dirname(entry); dir !== dirname(dir); dir = dirname(dir)) {
		if (!existsSync(join(dir, "package.json"))) continue
		const name = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name
		if (name !== "@pp/tee-seal" || !SEAL_CLIENT_HALF.includes(posix(relative(dir, entry))))
			throw new Error(`@pp/tee-seal resolves to ${entry}`)
		return dir
	}
	throw new Error(`@pp/tee-seal's entry ${entry} has no manifest above it`)
}

function realPath(path: string): string {
	try {
		return realpathSync(path)
	} catch {
		return path
	}
}

/** The file a module id names, as Vite's own `cleanUrl` reads it after the virtual prefix; none for a non-path id. */
function fileOf(id: string): string | undefined {
	const clean = bare(id).replace(/[?#].*$/s, "")
	return isAbsolute(clean) ? clean : undefined
}

/**
 * The ids in `ids` that name a file under `sealRoot` outside `SEAL_CLIENT_HALF`. The file is passed through `real`
 * first, so every spelling of one file (an alias, a link, a query or hash) is judged by where the file lives.
 */
export function sealLeaks(ids: Iterable<string>, sealRoot: string, real: (path: string) => string = (p) => p): string[] {
	return [...ids].filter((id) => {
		const file = fileOf(id)
		if (file === undefined) return false
		const rel = relative(sealRoot, real(file))
		const outside = rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)
		return !outside && !SEAL_CLIENT_HALF.includes(posix(rel))
	})
}

function packageFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
		const path = join(dir, e.name)
		if (e.isDirectory()) return e.name === "node_modules" ? [] : packageFiles(path)
		return e.isFile() ? [path] : []
	})
}

/** A file shorter than this is too short to recognise by its bytes; the package has none outside its client half. */
const RECOGNISABLE_BYTES = 32
/** The outputs an inlined asset lands in, as a data URL. */
const TEXT_OUTPUT = /\.(m?js|cjs|css|html)$/
/** A built script; one with no source file of its own came out of a worker build or a plugin. */
const SCRIPT = /\.[cm]?js$/
/** Vite's own test for an import that builds a worker (`?worker`, `?sharedworker`, either `&inline`). */
const WORKER_QUERY = /[?&](?:worker|sharedworker)(?:&|$)/

interface SealPackage {
	root: string
	/**
	 * Each file of the package's code (`src/`) outside the client half, by the base64 of its bytes: how Vite inlines a
	 * copy of it as a data URL. Only code: the package's documents and manifests may share their bytes with ordinary
	 * files, and a copy inlined by bytes carries no path to judge.
	 */
	inlined: readonly { file: string; base64: string }[]
}

function sealPackage(sealRoot: string): SealPackage {
	const inlined = packageFiles(join(sealRoot, "src"))
		.filter((f) => !SEAL_CLIENT_HALF.includes(posix(relative(sealRoot, f))))
		.map((file) => ({ file, bytes: readFileSync(file) }))
		.filter(({ bytes }) => bytes.length >= RECOGNISABLE_BYTES)
		.map(({ file, bytes }) => ({ file, base64: bytes.toString("base64") }))
	return { root: realPath(sealRoot), inlined }
}

function outputText(f: Rolldown.OutputBundle[string]): string {
	if (f.type === "chunk") return f.code
	return typeof f.source === "string" ? f.source : Buffer.from(f.source).toString("latin1")
}

/**
 * Fails the bundle when it holds a file of the package outside its client half: in its module graph (reachable code,
 * even if tree-shaken, means an import path exists), or as an asset copied by `new URL(…, import.meta.url)` or CSS
 * `url()`; and when a copy of its code (`src/`) is inlined as a data URL, under the size limit or by `?inline`. Returns
 * the module ids and assets it read.
 */
function checkSealBundle(ctx: Rolldown.PluginContext, bundle: Rolldown.OutputBundle, root: string, seal: SealPackage) {
	const outputs = Object.values(bundle)
	const assets = outputs.flatMap((f) => (f.type === "asset" ? [f] : []))
	const ids = [...ctx.getModuleIds()]
	const copies = assets.flatMap((a) => a.originalFileNames.map((n) => resolve(root, n)))
	const leaks = sealLeaks([...ids, ...copies], seal.root, realPath)
	for (const f of outputs.filter((o) => TEXT_OUTPUT.test(o.fileName))) {
		const text = outputText(f)
		for (const { file, base64 } of seal.inlined) if (text.includes(base64)) leaks.push(`${f.fileName} holds ${file} inline`)
	}
	if (leaks.length > 0) ctx.error(`the build holds @pp/tee-seal beyond its client half:\n  ${leaks.join("\n  ")}`)
	return { ids, assets }
}

/** What worker builds checked during one page build. */
interface WorkerRecord {
	/** The real file of each worker entry. */
	entries: Set<string>
	/** Each worker build's chunks, the worker scripts. */
	chunks: Set<string>
	/** Everything worker builds emitted; it reaches the page's bundle as assets with no source file of their own. */
	outputs: Set<string>
}

function workerRecord(): WorkerRecord {
	return { entries: new Set(), chunks: new Set(), outputs: new Set() }
}

function recordWorker(checked: WorkerRecord, bundle: Rolldown.OutputBundle): void {
	for (const f of Object.values(bundle)) {
		checked.outputs.add(f.fileName)
		if (f.type !== "chunk") continue
		checked.chunks.add(f.fileName)
		if (f.isEntry && f.facadeModuleId) checked.entries.add(realPath(fileOf(f.facadeModuleId) ?? f.facadeModuleId))
	}
}

/** The workers the page builds and the scripts it carries that no worker guard checked. */
function uncheckedWorkers(ids: readonly string[], assets: readonly Rolldown.OutputAsset[], checked: WorkerRecord): string[] {
	const named = ids.filter((id) => WORKER_QUERY.test(id))
	const unbuilt = named.filter((id) => !checked.entries.has(realPath(fileOf(id) ?? id)))
	const scripts = assets.filter((a) => a.originalFileNames.length === 0 && SCRIPT.test(a.fileName))
	return [...unbuilt, ...scripts.filter((a) => !checked.outputs.has(a.fileName)).map((a) => a.fileName)]
}

/** The seal guard's report for a page build. */
export function sealReport(pageModules: number, workerScripts: number, assets: number): string {
	return `${SEAL_GUARD_PASSED} (page modules ${pageModules}, worker scripts ${workerScripts}, assets ${assets}): none of @pp/tee-seal beyond its client half`
}

const SEAL_REPORT =
	/^seal guard passed \(page modules (\d+), worker scripts (\d+), assets (\d+)\): none of @pp\/tee-seal beyond its client half$/

/**
 * Fails any build that holds a file of `@pp/tee-seal` outside its client half (`checkSealBundle`). A worker is a
 * separate build the page's module list never shows, so `worker` goes in `worker.plugins` and records what it checked;
 * `page` then refuses a worker it names (`?worker`, inline or not) whose entry no worker guard checked, and a script
 * in its bundle with no source file that no worker guard emitted, so a worker built without the guard fails too. The
 * records last for the guard's life: a watch rebuild reuses the workers it built before without running their
 * plugins again. Both halves order `generateBundle` "post", so they see what every plugin's normal-order hook
 * emits; a later plugin that also orders "post" would run after them, and the page's config has none.
 */
export function sealGuard(sealRoot = sealPackageRoot()): { page: Plugin; worker: () => Plugin } {
	const seal = sealPackage(sealRoot)
	const checked = workerRecord()
	const worker = (): Plugin => {
		let root = ""
		return {
			name: "pp:seal-guard-worker",
			apply: "build",
			configResolved(config) {
				root = config.root
			},
			generateBundle: {
				order: "post",
				handler(_options, bundle) {
					checkSealBundle(this, bundle, root, seal)
					recordWorker(checked, bundle)
				},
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
		generateBundle: {
			order: "post",
			handler(_options, bundle) {
				const { ids, assets } = checkSealBundle(this, bundle, root, seal)
				const unchecked = uncheckedWorkers(ids, assets, checked)
				if (unchecked.length > 0) this.error(`the seal guard did not check these workers or scripts:\n  ${unchecked.join("\n  ")}`)
				logger?.info(sealReport(ids.length, assets.filter((a) => checked.chunks.has(a.fileName)).length, assets.length))
			},
		},
	}
	return { page, worker }
}

/**
 * The seal guard's report in a build's log, as `<label>: <report>`. Throws when no line is the whole report, or when a
 * stack-mode build, whose page starts workers, checked none.
 */
export function sealGuardLine(log: string, label: string, stackMode: boolean): string {
	const report = log
		.split("\n")
		.map((l) => SEAL_REPORT.exec(l.trim()))
		.find((m) => m !== null)
	if (!report) throw new Error(`the ${label} build passed but the seal guard never reported:\n${log}`)
	if (stackMode && report[2] === "0") throw new Error(`the ${label} build's seal guard checked no worker: ${report[0]}`)
	return `${label}: ${report[0]}`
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
