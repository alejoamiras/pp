import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join, sep } from "node:path"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { resolveExportedAsset } from "@nulo-sh/resolve-asset"
import { build, createLogger } from "vite"
import { expect, test, vi } from "vitest"
import { scratchDir } from "../../scripts/proc"
import { REGISTERED } from "../data/registered-artifacts"
import { HEADER_FILE, securityHeaders } from "./headers"
import {
	barretenbergLeaks,
	bufferSubpathAlias,
	buildOnlyLeaks,
	type ChunkView,
	emitSecurityHeaders,
	emitTarget,
	fixtureLeaks,
	GUARD_PASSED,
	oversizedRegistrations,
	previewSecurityHeaders,
	registrationSizeGuard,
	SEAL_CLIENT_HALF,
	SEAL_GUARD_PASSED,
	sealGuard,
	sealLeaks,
	sealPackageRoot,
	stackBuildGuard,
	TARGET_FILE,
} from "./plugins"
import type { PublicTarget } from "./target"

const TARGET: PublicTarget = {
	nodeUrl: "http://127.0.0.1:8080",
	l1RpcUrl: "http://127.0.0.1:8545",
	l1ChainId: 31337,
	rollupVersion: 7,
	walletUrls: [],
	dataMode: "fixtures",
	connector: "fixture",
	stack: null,
}

test("the stack guard flags fixture modules and the fixture marker, and nothing else", () => {
	const fixtures = join("/app", "src", "data", "fixtures")
	const clean = [
		join("/app", "src", "main.tsx"),
		join("/app", "src", "data", "adapters", "index.ts"),
		join("/app", "src", "data", "fixtures-old", "x.ts"),
	]
	expect(fixtureLeaks(clean, [{ fileName: "assets/index.js", text: "const fixtures = 1" }], fixtures)).toEqual([])
	const leaks = fixtureLeaks(
		[...clean, join(fixtures, "index.ts"), `\0${join(fixtures, "connector.ts")}?used`],
		[{ fileName: "assets/index.js", text: "window.__ppFixtures={}" }],
		fixtures,
	)
	expect(leaks).toHaveLength(3)
	expect(fixtureLeaks([join(fixtures, "index.ts")], [], `${fixtures}${sep}`)).toEqual([`module ${join(fixtures, "index.ts")}`])
})

const STORE = "/repo/node_modules/.bun/@aztec-labs+noir-contracts.js@6.0.0/node_modules/@aztec-labs/noir-contracts.js"
const FPC_JS = join(STORE, "dest", "SponsoredFPC.js")
const SESSION = "/app/src/data/adapters/session.ts"

/** The app's shape: an entry, a chunk it imports, and the session behind a dynamic import. */
function chunks(at: { entry?: string[]; shared?: string[]; session?: string[]; other?: string[] }, sessionStatic = false): ChunkView[] {
	return [
		{ fileName: "index.js", isEntry: true, facadeModuleId: "/app/index.html", imports: ["shared.js"], moduleIds: at.entry ?? [] },
		{
			fileName: "shared.js",
			isEntry: false,
			facadeModuleId: null,
			imports: sessionStatic ? ["session.js"] : [],
			moduleIds: at.shared ?? [],
		},
		{ fileName: "session.js", isEntry: false, facadeModuleId: SESSION, imports: ["shared.js"], moduleIds: at.session ?? [] },
		{
			fileName: "connector.js",
			isEntry: false,
			facadeModuleId: "/app/src/data/wallet/connector.ts",
			imports: [],
			moduleIds: at.other ?? [],
		},
	]
}

test("the stack guard lets the SponsoredFPC artifact into the lazy session chunk alone, and refuses other build-only code anywhere", () => {
	expect(buildOnlyLeaks([FPC_JS], chunks({ session: [FPC_JS] }), SESSION)).toEqual([])
	expect(buildOnlyLeaks([FPC_JS], chunks({ entry: [FPC_JS] }), SESSION)).toEqual([`index.js holds ${FPC_JS}`])
	expect(buildOnlyLeaks([FPC_JS], chunks({ shared: [FPC_JS] }), SESSION)).toEqual([`shared.js holds ${FPC_JS}`])
	expect(buildOnlyLeaks([FPC_JS], chunks({ other: [FPC_JS] }), SESSION)).toEqual([`connector.js holds ${FPC_JS}`])
	// A session chunk the entry reaches statically loads with the page.
	expect(buildOnlyLeaks([FPC_JS], chunks({ session: [FPC_JS] }, true), SESSION)).toEqual([`session.js holds ${FPC_JS}`])
	const elsewhere = [
		join(STORE, "dest", "Token.js"),
		"\0/app/src/build/sponsored-fpc.ts",
		"/repo/packages/local-stack/src/seed.ts",
		"/repo/node_modules/@pp/pp-env/src/index.ts",
		"/app/src/data/adapters/index.ts",
		"/app/src/data/adapters/demo-sender.ts",
	]
	expect(buildOnlyLeaks(elsewhere, chunks({}), SESSION)).toEqual(elsewhere.slice(0, 4).map((id) => `module ${id}`))
	// An entry's imports name external modules too, which are no chunk.
	const external: ChunkView = {
		fileName: "index.js",
		isEntry: true,
		facadeModuleId: null,
		imports: ["https://cdn.example/x.js"],
		moduleIds: [],
	}
	expect(buildOnlyLeaks([], [external], SESSION)).toEqual([])
})

const BB = "/repo/node_modules/.bun/@aztec-foundation+bb.js@6.0.0/node_modules/@aztec-foundation/bb.js/dest/browser/index.js"
const SYNC = "/repo/node_modules/.bun/@aztec-labs+foundation@6.0.0/node_modules/@aztec-labs/foundation/dest/crypto/sync/index.js"
const POSEIDON = "/repo/node_modules/.bun/@aztec-labs+foundation@6.0.0/node_modules/@aztec-labs/foundation/dest/crypto/poseidon/index.js"
const NOTE_COMMITMENT = "/repo/packages/bridge-spec/src/note-commitment.ts"
const BIRTH = "/repo/node_modules/@pp/bridge-spec/src/birth.ts"
const SPEC_AZTEC = "/repo/packages/bridge-spec/src/aztec/da.ts"
const REQUESTS = "/app/src/data/adapters/requests.ts"

test("the stack guard keeps Barretenberg out of the page's first chunks and crypto/sync out of the request adapter's static imports", () => {
	const none = new Map([[REQUESTS, []]])
	const specRoot = ["/repo/packages/bridge-spec/src/index.ts", "/repo/node_modules/@pp/bridge-spec/src/fields.ts"]
	expect(barretenbergLeaks(chunks({ entry: specRoot, session: [BB, SYNC, NOTE_COMMITMENT], other: [BB] }), none, REQUESTS)).toEqual([])
	for (const id of [BB, SYNC, NOTE_COMMITMENT, BIRTH, SPEC_AZTEC]) {
		expect(barretenbergLeaks(chunks({ entry: [id] }), none, REQUESTS)).toEqual([`index.js holds ${id}`])
		expect(barretenbergLeaks(chunks({ shared: [`\0${id}`] }), none, REQUESTS)).toEqual([`shared.js holds \0${id}`])
	}
	expect(barretenbergLeaks(chunks({ session: [SYNC] }, true), none, REQUESTS)).toEqual([`session.js holds ${SYNC}`])
	const graph = (adapter: string[]) =>
		new Map([
			[REQUESTS, adapter],
			[NOTE_COMMITMENT, [POSEIDON]],
			[POSEIDON, [BB]],
			[BIRTH, [SYNC]],
		])
	expect(barretenbergLeaks(chunks({}), graph([NOTE_COMMITMENT, BIRTH]), REQUESTS)).toEqual([`${REQUESTS} imports ${SYNC} statically`])
	expect(barretenbergLeaks(chunks({}), graph([NOTE_COMMITMENT]), REQUESTS)).toEqual([])
	expect(barretenbergLeaks(chunks({}), new Map(), REQUESTS)).toEqual([`${REQUESTS} is not in the module graph`])
})

const ARTIFACT = resolveExportedAsset("@aztec-labs/noir-contracts.js", "artifacts/sponsored_fpc_contract-SponsoredFPC", {
	from: import.meta.url,
})

const lazyImport = (path: string) => `import(${JSON.stringify(path)}).then((m) => console.log(m.name))`

/** An app of `files`, named under its root with `src/main.ts` as the page's entry, built with the guard alone. */
async function guardedBuild(files: Record<string, string>): Promise<void> {
	const dir = scratchDir("guard-build")
	try {
		writeFileSync(join(dir, "index.html"), '<!doctype html><script type="module" src="/src/main.ts"></script>')
		for (const [path, text] of Object.entries(files)) {
			mkdirSync(dirname(join(dir, path)), { recursive: true })
			writeFileSync(join(dir, path), `${text}\n`)
		}
		await build({
			configFile: false,
			root: dir,
			logLevel: "silent",
			build: { outDir: join(dir, "dist") },
			plugins: [stackBuildGuard(dir)],
		})
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
}

/** `lazy` puts the artifact behind the session's dynamic import; the request adapter loads on demand either way. */
const sessionApp = (lazy: boolean) => ({
	"src/data/adapters/session.ts": `import a from ${JSON.stringify(ARTIFACT)}\nexport const name = a.name`,
	"src/data/adapters/requests.ts": 'export const name = "requests"',
	"src/main.ts": [
		lazy ? lazyImport("./data/adapters/session.ts") : `import a from ${JSON.stringify(ARTIFACT)}\nconsole.log(a.name)`,
		lazyImport("./data/adapters/requests.ts"),
	].join("\n"),
})

test("a real build fails when the page's entry imports the SponsoredFPC artifact, and passes when only the session does", async () => {
	await expect(guardedBuild(sessionApp(false))).rejects.toThrow(
		/build-time-only code:[\s\S]*index-[\w-]+\.js holds .*sponsored_fpc_contract-SponsoredFPC\.json/,
	)
	await expect(guardedBuild(sessionApp(true))).resolves.toBeUndefined()
}, 60_000)

/** A stand-in at the path the guard matches, imported by a request adapter the page loads on demand. */
const requestsApp = (requests: string) => ({
	"node_modules/@aztec-labs/foundation/dest/crypto/sync/index.js": "export const h = 1",
	"src/data/adapters/requests.ts": requests,
	"src/main.ts": lazyImport("./data/adapters/requests.ts"),
})
const SYNC_FROM_ADAPTER = JSON.stringify("../../../node_modules/@aztec-labs/foundation/dest/crypto/sync/index.js")

test("a real build fails when the request adapter imports crypto/sync statically, and passes when it imports it on call", async () => {
	await expect(guardedBuild(requestsApp(`import { h } from ${SYNC_FROM_ADAPTER}\nexport const name = h`))).rejects.toThrow(
		/Barretenberg before it is needed:[\s\S]*requests\.ts imports .*crypto[\\/]sync[\\/]index\.js statically/,
	)
	await expect(
		guardedBuild(requestsApp(`export const name = () => import(${SYNC_FROM_ADAPTER}).then((m) => m.h)`)),
	).resolves.toBeUndefined()
}, 60_000)

type Hook = ((...args: unknown[]) => unknown) | { handler: (...args: unknown[]) => unknown } | undefined

/** Calls a plugin hook the way the bundler does, with `ctx` as its `this`. */
function run(hook: unknown, ctx: object, ...args: unknown[]): unknown {
	const h = hook as Hook
	if (h === undefined) throw new Error("the plugin has no such hook")
	return (typeof h === "function" ? h : h.handler).apply(ctx, args)
}

test("a stack build fails when a file copied beside the bundle (as from public/) names the fixture marker", () => {
	const dir = scratchDir("guard-output")
	try {
		const html = "<!doctype html>"
		mkdirSync(join(dir, "assets"))
		writeFileSync(join(dir, "index.html"), html)
		writeFileSync(join(dir, "assets", "copied.txt"), "window.__ppFixtures = 1")
		const guard = stackBuildGuard("/app")
		const ctx = {
			getModuleIds: () => [join("/app", "src", "main.tsx")][Symbol.iterator](),
			getModuleInfo: () => ({ importedIds: [] }),
			error: (message: string): never => {
				throw new Error(message)
			},
		}
		run(guard.configResolved, ctx, { root: "/app", build: { outDir: dir }, logger: { info() {} } })
		// The bundle holds only the page; the copied file exists on disk alone, as Vite's public copy leaves it.
		const bundle = { "index.html": { type: "asset", fileName: "index.html", source: html } }
		run(guard.generateBundle, ctx, {}, bundle)
		expect(() => run(guard.writeBundle, ctx, { dir }, bundle)).toThrow("assets/copied.txt names __ppFixtures")
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test("a build writes its target and that target's header set beside the page, and the buffer alias takes that one path alone", () => {
	const files: { fileName: string; source: string }[] = []
	const ctx = { emitFile: (f: { fileName: string; source: string }) => files.push(f) }
	run(emitSecurityHeaders(TARGET).generateBundle, ctx)
	run(emitTarget(TARGET).generateBundle, ctx)
	expect(files.map((f) => [f.fileName, JSON.parse(f.source)])).toEqual([
		[HEADER_FILE, securityHeaders(TARGET)],
		[TARGET_FILE, TARGET],
	])
	const config = run(bufferSubpathAlias("/shim.js").config, {}) as { resolve: { alias: { find: RegExp }[] } }
	expect(["buffer/index.js", "buffer/index.json"].map((id) => config.resolve.alias[0]?.find.test(id))).toEqual([true, false])
})

test("preview will not start without the build's header set, and sends it on every response", () => {
	const dir = scratchDir("preview-headers")
	try {
		const middlewares: ((req: unknown, res: unknown, next: () => void) => void)[] = []
		const server = {
			config: { root: dir, build: { outDir: "dist" } },
			middlewares: { use: (f: (typeof middlewares)[number]) => middlewares.push(f) },
		}
		const plugin = previewSecurityHeaders()
		expect(() => run(plugin.configurePreviewServer, {}, server)).toThrow(/is missing/)
		mkdirSync(join(dir, "dist"))
		writeFileSync(join(dir, "dist", HEADER_FILE), JSON.stringify(securityHeaders(TARGET)))
		run(plugin.configurePreviewServer, {}, server)
		const sent = new Map<string, string>()
		const next = vi.fn()
		middlewares[0]?.({}, { setHeader: (name: string, value: string) => sent.set(name, value) }, next)
		expect([Object.fromEntries(sent), next.mock.calls.length]).toEqual([securityHeaders(TARGET), 1])
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test("a clean stack build passes the guard, which logs it, reads the directory the bundler wrote, and fails on a fixture module", () => {
	const dir = scratchDir("guard-clean")
	const other = scratchDir("guard-other")
	try {
		writeFileSync(join(dir, "index.html"), "<!doctype html>")
		writeFileSync(join(other, "copied.txt"), "window.__ppFixtures = 1")
		const bundle = { "index.html": { type: "asset", fileName: "index.html", source: "" } }
		const guarded = (ids: string[]) => {
			const guard = stackBuildGuard("/app")
			const info = vi.fn()
			const ctx = {
				getModuleIds: () => ids[Symbol.iterator](),
				getModuleInfo: () => ({ importedIds: [] }),
				error: (message: string): never => {
					throw new Error(message)
				},
			}
			run(guard.configResolved, ctx, { root: "/app", build: { outDir: dir }, logger: { info } })
			run(guard.generateBundle, ctx, {}, bundle)
			return { info, write: (options: object) => run(guard.writeBundle, ctx, options, bundle) }
		}
		const clean = guarded([join("/app", "src", "main.tsx"), join("/app", "src", "data", "adapters", "requests.ts")])
		clean.write({})
		expect(clean.info).toHaveBeenCalledWith(expect.stringContaining(GUARD_PASSED))
		expect(() => clean.write({ dir: other })).toThrow("copied.txt names __ppFixtures")
		const fixture = join("/app", "src", "data", "fixtures", "index.ts")
		expect(() => guarded([fixture]).write({})).toThrow(`module ${fixture}`)
	} finally {
		rmSync(dir, { recursive: true, force: true })
		rmSync(other, { recursive: true, force: true })
	}
})

// Fails if a build would let through an extension wallet's registration past the largest size measured to
// register, or would stop the page's own registrations today.
test("the registration size guard fails a build over the measured size and passes the page's registrations", () => {
	const sent = REGISTERED.extension
	expect(oversizedRegistrations(sent)).toEqual([])
	const bytes = Buffer.byteLength(jsonStringify(sent.token))
	expect(oversizedRegistrations(sent, bytes - 1)).toEqual([`token: ${bytes} bytes`])
	const start = registrationSizeGuard(sent, bytes - 1).buildStart as (this: unknown) => void
	const ctx = {
		error(message: string): never {
			throw new Error(message)
		},
	}
	expect(() => start.call(ctx)).toThrow(/exceeds the largest size measured to register/)
	expect(() => (registrationSizeGuard(sent).buildStart as (this: unknown) => void).call(ctx)).not.toThrow()
})

test("the seal guard refuses every file of the package outside its client half, however its path is spelled", () => {
	const seal = join("/repo", "packages", "seal")
	const linked = join("/repo", "apps", "web", "node_modules", "@pp", "seal")
	const real = (p: string) => (p.startsWith(linked) ? seal + p.slice(linked.length) : p)
	const recipient = join(seal, "src", "testing.ts")
	const allowed = [join(seal, "src", "index.ts"), join(seal, "src", "envelope.ts"), join(linked, "src", "index.ts")]
	const outside = [join("/repo", "packages", "sealed", "src", "testing.ts"), join(seal, "..", "other", "a.ts")]
	expect(sealLeaks([...allowed, ...outside], seal, real)).toEqual([])
	const spellings = [recipient, `\0${recipient}?commonjs-proxy`, `${recipient}?raw`, join(linked, "src", "testing.ts")]
	const others = [join(seal, "src", "other.ts"), join(seal, "package.json"), join(seal, "envelope.ts"), join(seal, "..x")]
	expect(sealLeaks([...spellings, ...others], seal, real)).toEqual([...spellings, ...others])
})

test("the seal guard's root is the real package, holding its entry and every client-half file", () => {
	const root = sealPackageRoot()
	expect(root.split(sep).slice(-2)).toEqual(["packages", "tee-seal"])
	for (const f of SEAL_CLIENT_HALF) expect(existsSync(join(root, f)), f).toBe(true)
})

const WORKER = 'new Worker(new URL("./w.ts", import.meta.url), { type: "module" }).postMessage(1)'

/**
 * Builds an app whose page entry is `main`, beside a package at `seal/` laid out like the real one, with the seal
 * guard on the page and, unless `guardWorkers` is false, on its workers. `split-` is an alias that ends inside the
 * package's name, and `linked/` a link to the package that `preserveSymlinks` leaves unresolved. Returns what the
 * guard logged.
 */
async function sealedBuild(
	main: string,
	files: Record<string, string> = {},
	{ guardWorkers = true, preserveSymlinks = false } = {},
): Promise<string[]> {
	const dir = scratchDir("seal-build")
	try {
		const app: Record<string, string> = {
			"index.html": '<!doctype html><script type="module" src="/src/main.ts"></script>',
			"seal/src/index.ts": 'export { label } from "./envelope.ts"',
			"seal/src/envelope.ts": 'export const label = "client"',
			"seal/src/testing.ts": 'export const recipient = "tests"',
			"src/main.ts": main,
			...files,
		}
		for (const [path, text] of Object.entries(app)) {
			mkdirSync(dirname(join(dir, path)), { recursive: true })
			writeFileSync(join(dir, path), `${text}\n`)
		}
		symlinkSync(join(dir, "seal"), join(dir, "linked"))
		const seal = sealGuard(join(dir, "seal"))
		const customLogger = createLogger("silent")
		const info = vi.spyOn(customLogger, "info")
		await build({
			configFile: false,
			root: dir,
			customLogger,
			build: { outDir: join(dir, "dist"), assetsInlineLimit: 0 },
			resolve: { alias: [{ find: /^split-/, replacement: join(dir, "se") }], preserveSymlinks },
			worker: { format: "es", plugins: () => (guardWorkers ? [seal.worker()] : []) },
			plugins: [seal.page],
		})
		return info.mock.calls.map(([line]) => line)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
}

test("a real build passes the client half in the page and a worker, and fails on any other file of the package", async () => {
	const client = 'import { label } from "../seal/src/index.ts"\nconsole.log(label)'
	const passed = await sealedBuild(`${client}\n${WORKER}`, { "src/w.ts": client })
	expect(passed).toContainEqual(expect.stringMatching(new RegExp(`^${SEAL_GUARD_PASSED} \\(page modules \\d+, worker scripts 1,`)))
	const refused = /beyond its client half:\n {2}.*seal[\\/]src[\\/]testing\.ts/
	const recipient = 'import { recipient } from "../seal/src/testing.ts"\nconsole.log(recipient)'
	await expect(sealedBuild(recipient)).rejects.toThrow(refused)
	await expect(sealedBuild('import { recipient } from "split-al/src/testing.ts"\nconsole.log(recipient)')).rejects.toThrow(refused)
	await expect(sealedBuild('console.log(new URL("../seal/src/testing.ts", import.meta.url).href)')).rejects.toThrow(refused)
	await expect(sealedBuild(WORKER, { "src/w.ts": recipient })).rejects.toThrow(refused)
	const linked = sealedBuild(
		'import { recipient } from "../linked/src/testing.ts"\nconsole.log(recipient)',
		{},
		{ preserveSymlinks: true },
	)
	await expect(linked).rejects.toThrow(/beyond its client half:\n {2}.*linked[\\/]src[\\/]testing\.ts/)
	const unguarded = sealedBuild(WORKER, { "src/w.ts": client }, { guardWorkers: false })
	await expect(unguarded).rejects.toThrow(/did not check these worker scripts:\n {2}assets\/w-/)
}, 60_000)
