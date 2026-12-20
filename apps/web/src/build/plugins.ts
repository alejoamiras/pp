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
	for (const id of moduleIds) if (located(id).startsWith(prefix)) leaks.push(`module ${id}`)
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
/** Where a module id or copied file lives, so a query, a hash or a link reads as the file itself. */
const located = (id: string, real: (path: string) => string = realPath): string => real(fileOf(id) ?? bare(id))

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
 * while no entry reaches that chunk statically: the page then fetches it at sign-in, never at load. A file in `copies`
 * reaches no chunk, so none of them is allowed as a copy.
 */
export function buildOnlyLeaks(
	moduleIds: Iterable<string>,
	chunks: readonly ChunkView[],
	sessionEntry: string,
	copies: Iterable<string> = [],
): string[] {
	const buildOnly = (id: string) => BUILD_DERIVATION.test(id) || STACK_PACKAGES.test(id) || CONTRACT_ARTIFACTS.test(id)
	const leaks = [...moduleIds].filter((id) => buildOnly(located(id)) && !SESSION_ONLY.test(located(id))).map((id) => `module ${id}`)
	for (const file of copies) if (buildOnly(located(file))) leaks.push(`module ${file}`)
	const initial = initialChunks(chunks)
	for (const c of chunks) {
		if (c.facadeModuleId !== null && located(c.facadeModuleId) === sessionEntry && !initial.has(c.fileName)) continue
		for (const id of c.moduleIds) if (SESSION_ONLY.test(located(id))) leaks.push(`${c.fileName} holds ${id}`)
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
		for (const id of c.moduleIds) if (atLoad(located(id))) leaks.push(`${c.fileName} holds ${id}`)
	}
	// A query spelling (`?raw`) names the adapter's file without its imports: every spelling is walked, and only the
	// plain one shows the adapter is in the graph.
	const adapters = [...imports.keys()].filter((id) => located(id) === requestAdapter)
	if (!adapters.some((id) => fileOf(id) === bare(id))) return [...leaks, `${requestAdapter} is not in the module graph`]
	for (const adapter of adapters)
		for (const id of staticGraph(imports, adapter))
			if (CRYPTO_SYNC.test(located(id))) leaks.push(`${requestAdapter} imports ${id} statically`)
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
 * Fails a stack build that holds a fixture file or build-only code (`fixtureLeaks`, `buildOnlyLeaks`) in its module graph,
 * copied as an asset or inlined as a data URL, or output naming the fixture marker, or that loads Barretenberg where
 * `barretenbergLeaks` refuses it. The page's written output is read back, as Vite copies `public/` beside the bundle. A
 * worker is a separate build: `worker` goes in `worker.plugins` and applies every rule but Barretenberg's (the prover
 * worker starts it), and both halves refuse what no worker half checked, as `sealGuard`'s do.
 */
export function stackBuildGuard(appRoot: string): { page: Plugin; worker: () => Plugin } {
	const app = realPath(appRoot)
	const fixturesDir = realPath(join(app, "src", "data", "fixtures"))
	const sessionEntry = join(app, "src", "data", "adapters", "session.ts")
	const requestAdapter = join(app, "src", "data", "adapters", "requests.ts")
	const derivation = join(app, "src", "build", "sponsored-fpc.ts")
	const inlined = inlineForms([...(existsSync(fixturesDir) ? packageFiles(fixturesDir) : []), derivation].filter(existsSync))
	const codeLeaks = (ids: string[], copies: string[], chunks: readonly ChunkView[], files: BundleFile[]) => [
		...fixtureLeaks([...ids, ...copies], files, fixturesDir),
		...inlinedCopies(files, inlined),
		...buildOnlyLeaks(ids, chunks, sessionEntry, copies),
	]
	const checked = workerRecord("stack-build guard")
	const worker = (): Plugin => {
		let root = ""
		return {
			name: "pp:stack-build-guard-worker",
			apply: "build",
			configResolved(config) {
				root = config.root
			},
			generateBundle: {
				order: "post",
				handler(_options, bundle) {
					const ids = [...this.getModuleIds()]
					const leaks = codeLeaks(ids, copiedFiles(bundle, root), chunkViews(bundle), bundleFiles(bundle))
					if (leaks.length > 0)
						this.error(`a stack build's worker ships fixture or build-time-only code:\n  ${leaks.join("\n  ")}`)
					recordWorker(checked, bundle)
					refuseUnchecked(this, ids, bundle, checked)
				},
			},
		}
	}
	let logger: Logger | undefined
	let root = ""
	let outDir = ""
	let ids: string[] = []
	let imports: StaticImports = new Map()
	let chunks: ChunkView[] = []
	const page: Plugin = {
		name: "pp:stack-build-guard",
		apply: "build",
		configResolved(config) {
			logger = config.logger
			root = config.root
			outDir = resolve(config.root, config.build.outDir)
		},
		generateBundle(_options, bundle) {
			ids = [...this.getModuleIds()]
			imports = new Map(ids.map((id) => [id, this.getModuleInfo(id)?.importedIds ?? []]))
			chunks = chunkViews(bundle)
		},
		writeBundle(options, bundle) {
			refuseUnchecked(this, ids, bundle, checked)
			const files = readOutput(options.dir ?? outDir)
			const leaks = codeLeaks(ids, copiedFiles(bundle, root), chunks, files)
			if (leaks.length > 0) this.error(`stack build ships fixture or build-time-only code:\n  ${leaks.join("\n  ")}`)
			const early = barretenbergLeaks(chunks, imports, requestAdapter)
			if (early.length > 0) this.error(`stack build loads Barretenberg before it is needed:\n  ${early.join("\n  ")}`)
			const workers = Object.values(bundle).filter((f) => f.type === "asset" && checked.chunks.has(f.fileName)).length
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
		if (fileOf(id) === undefined) return false
		const rel = relative(sealRoot, located(id, real))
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

/** A file shorter than this is too short to recognise by its bytes; neither guard's files have any that matter. */
const RECOGNISABLE_BYTES = 32
/** The outputs an inlined asset lands in, as a data URL. */
const TEXT_OUTPUT = /\.(m?js|cjs|css|html)$/
/** A script; one a build carries as an asset can start a worker that no guard built. */
const SCRIPT = /\.[cm]?js$/i
/** Vite's own test for an import that builds a worker (`?worker`, `?sharedworker`, either `&inline`). */
const WORKER_QUERY = /[?&](?:worker|sharedworker)(?:&|$)/

interface SealPackage {
	root: string
	/**
	 * Each file of the package's code (`src/`) outside the client half, by the base64 of its bytes: how Vite inlines a
	 * copy of it as a data URL. Only code: the package's documents and manifests may share their bytes with ordinary
	 * files, and a copy inlined by bytes carries no path to judge.
	 */
	inlined: readonly InlineForm[]
}

interface InlineForm {
	file: string
	base64: string
}

/** Each of `files` long enough to recognise, by the base64 of its bytes: how Vite inlines a copy as a data URL. */
function inlineForms(files: readonly string[]): InlineForm[] {
	return files
		.map((file) => ({ file, bytes: readFileSync(file) }))
		.filter(({ bytes }) => bytes.length >= RECOGNISABLE_BYTES)
		.map(({ file, bytes }) => ({ file, base64: bytes.toString("base64") }))
}

/** Each text output in `files` that holds an inlined copy of a file in `forms`. */
function inlinedCopies(files: readonly BundleFile[], forms: readonly InlineForm[]): string[] {
	return files
		.filter((f) => TEXT_OUTPUT.test(f.fileName))
		.flatMap((f) => forms.filter((c) => f.text.includes(c.base64)).map((c) => `${f.fileName} holds ${c.file} inline`))
}

function sealPackage(sealRoot: string): SealPackage {
	const code = packageFiles(join(sealRoot, "src")).filter((f) => !SEAL_CLIENT_HALF.includes(posix(relative(sealRoot, f))))
	return { root: realPath(sealRoot), inlined: inlineForms(code) }
}

function outputText(f: Rolldown.OutputBundle[string]): string {
	if (f.type === "chunk") return f.code
	return typeof f.source === "string" ? f.source : Buffer.from(f.source).toString("latin1")
}

function bundleFiles(bundle: Rolldown.OutputBundle): BundleFile[] {
	return Object.values(bundle).map((f) => ({ fileName: f.fileName, text: outputText(f) }))
}

/** The files the bundle's assets were copied from (`new URL(…, import.meta.url)`, CSS `url()`), resolved against `root`. */
function copiedFiles(bundle: Rolldown.OutputBundle, root: string): string[] {
	return Object.values(bundle).flatMap((f) => (f.type === "asset" ? f.originalFileNames.map((n) => resolve(root, n)) : []))
}

/**
 * Fails the bundle when it holds a file of the package outside its client half: in its module graph (reachable code,
 * even if tree-shaken, means an import path exists), or as an asset copied by `new URL(…, import.meta.url)` or CSS
 * `url()`; and when a copy of its code (`src/`) is inlined as a data URL, under the size limit or by `?inline`. Returns
 * the module ids it read.
 */
function checkSealBundle(ctx: Rolldown.PluginContext, bundle: Rolldown.OutputBundle, root: string, seal: SealPackage) {
	const ids = [...ctx.getModuleIds()]
	const leaks = [
		...sealLeaks([...ids, ...copiedFiles(bundle, root)], seal.root, realPath),
		...inlinedCopies(bundleFiles(bundle), seal.inlined),
	]
	if (leaks.length > 0) ctx.error(`the build holds @pp/tee-seal beyond its client half:\n  ${leaks.join("\n  ")}`)
	return ids
}

/** What a guard's worker halves checked, for the guard's life. */
interface WorkerRecord {
	guard: string
	/** The real file of each worker entry. */
	entries: Set<string>
	/** Each worker build's chunks: the only scripts a build that starts workers may carry as assets. */
	chunks: Set<string>
}

function workerRecord(guard: string): WorkerRecord {
	return { guard, entries: new Set(), chunks: new Set() }
}

function recordWorker(checked: WorkerRecord, bundle: Rolldown.OutputBundle): void {
	for (const f of Object.values(bundle)) {
		if (f.type !== "chunk") continue
		checked.chunks.add(f.fileName)
		if (f.isEntry && f.facadeModuleId) checked.entries.add(located(f.facadeModuleId))
	}
}

/**
 * Fails a build that names a worker (`?worker`, inline or not) whose entry no worker half checked, or carries a script
 * asset that is not a checked worker's chunk: a copied or emitted script can start a worker that no guard built. A
 * worker half records its own bundle first, so a worker that names itself counts as checked.
 */
function refuseUnchecked(ctx: Rolldown.PluginContext, ids: readonly string[], bundle: Rolldown.OutputBundle, checked: WorkerRecord) {
	const unbuilt = ids.filter((id) => WORKER_QUERY.test(id) && !checked.entries.has(located(id)))
	const scripts = Object.values(bundle).filter((f) => f.type === "asset" && SCRIPT.test(f.fileName) && !checked.chunks.has(f.fileName))
	const unchecked = [...unbuilt, ...scripts.map((f) => f.fileName)]
	if (unchecked.length > 0) ctx.error(`the ${checked.guard} did not check these workers or scripts:\n  ${unchecked.join("\n  ")}`)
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
 * every build then refuses a worker or script that no worker half checked (`refuseUnchecked`), so a worker built
 * without the guard fails too, at any depth. The records last for the guard's life: a watch rebuild reuses the workers
 * it built before without running their plugins again. Both halves order `generateBundle` "post", so they see what
 * every plugin's normal-order hook emits; a later plugin that also orders "post" would run after them, and the page's
 * config has none.
 */
export function sealGuard(sealRoot = sealPackageRoot()): { page: Plugin; worker: () => Plugin } {
	const seal = sealPackage(sealRoot)
	const checked = workerRecord("seal guard")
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
					const ids = checkSealBundle(this, bundle, root, seal)
					recordWorker(checked, bundle)
					refuseUnchecked(this, ids, bundle, checked)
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
				const ids = checkSealBundle(this, bundle, root, seal)
				refuseUnchecked(this, ids, bundle, checked)
				const assets = Object.values(bundle).filter((f) => f.type === "asset")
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
