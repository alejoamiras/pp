import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join, sep } from "node:path"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { resolveExportedAsset, resolvePackageAsset } from "@nulo-sh/resolve-asset"
import { build, createLogger, type Plugin, resolveConfig } from "vite"
import { expect, onTestFinished, test, vi } from "vitest"
import { APP_ROOT, scratchDir } from "../../scripts/proc"
import { REGISTERED } from "../data/registered-artifacts"
import { MANIFEST } from "./fixtures/stack-manifest"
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
	sealGuardLine,
	sealLeaks,
	sealPackageRoot,
	sealReport,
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
	// A query or hash names the same file.
	const queried = ["/app/src/build/sponsored-fpc.ts?raw", `${join(STORE, "dest", "Token.js")}#x`]
	expect(buildOnlyLeaks(queried, chunks({}), SESSION)).toEqual(queried.map((id) => `module ${id}`))
	expect(buildOnlyLeaks([], chunks({ entry: [`${FPC_JS}?x`] }), SESSION)).toEqual([`index.js holds ${FPC_JS}?x`])
	const sessionQueried = chunks({ session: [FPC_JS] }).map((c) =>
		c.facadeModuleId === SESSION ? { ...c, facadeModuleId: `${SESSION}?v` } : c,
	)
	expect(buildOnlyLeaks([], sessionQueried, SESSION)).toEqual([])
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
	expect(barretenbergLeaks(chunks({ entry: [`${NOTE_COMMITMENT}?x`] }), none, REQUESTS)).toEqual([`index.js holds ${NOTE_COMMITMENT}?x`])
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
	const rawFirst = new Map([
		[`${REQUESTS}?raw`, []],
		[REQUESTS, [SYNC]],
	])
	expect(barretenbergLeaks(chunks({}), rawFirst, REQUESTS)).toEqual([`${REQUESTS} imports ${SYNC} statically`])
	const rawOnly = new Map([[`${REQUESTS}?raw`, []]])
	expect(barretenbergLeaks(chunks({}), rawOnly, REQUESTS)).toEqual([`${REQUESTS} is not in the module graph`])
})

const ARTIFACT = resolveExportedAsset("@aztec-labs/noir-contracts.js", "artifacts/sponsored_fpc_contract-SponsoredFPC", {
	from: import.meta.url,
})

const lazyImport = (path: string) => `import(${JSON.stringify(path)}).then((m) => console.log(m.name))`
const WORKER = 'new Worker(new URL("./w.ts", import.meta.url), { type: "module" }).postMessage(1)'
const NESTED = 'new Worker(new URL("./v.ts", import.meta.url), { type: "module" }).postMessage(1)'
/** Imports a value from `src/m.ts`, which re-exports beside it what the bundle then tree-shakes away. */
const SHAKEN = 'import { used } from "./m.ts"\nconsole.log(used)'

/**
 * An app of `files`, named under its root with `src/main.ts` as the page's entry, built with the guard alone: its page
 * half, and its worker half on every worker (`"outer"`: on the first worker build alone, not those it starts), followed
 * there by `workerPlugins`; `plugins` follow the page half. `linked` builds through a link to the app's directory, which
 * `preserveSymlinks` leaves unresolved in every id; `links` makes each path a link to its target.
 */
async function guardedBuild(
	files: Record<string, string>,
	{
		guardWorkers = true as boolean | "outer",
		workerPlugins = [] as Plugin[],
		plugins = [] as Plugin[],
		linked = false,
		preserveSymlinks = false,
		links = {} as Record<string, string>,
	} = {},
): Promise<void> {
	const dir = scratchDir("guard-build")
	const root = linked ? `${dir}-link` : dir
	try {
		writeFileSync(join(dir, "index.html"), '<!doctype html><script type="module" src="/src/main.ts"></script>')
		for (const [path, text] of Object.entries(files)) {
			mkdirSync(dirname(join(dir, path)), { recursive: true })
			writeFileSync(join(dir, path), `${text}\n`)
		}
		for (const [path, target] of Object.entries(links)) symlinkSync(target, join(dir, path))
		if (linked) symlinkSync(dir, root)
		const guard = stackBuildGuard(root)
		let workerBuilds = 0
		const guarded = () => (guardWorkers === "outer" ? workerBuilds++ === 0 : guardWorkers)
		await build({
			configFile: false,
			root,
			logLevel: "silent",
			build: { outDir: join(root, "dist") },
			resolve: { preserveSymlinks },
			worker: { format: "es", plugins: () => [...(guarded() ? [guard.worker()] : []), ...workerPlugins] },
			plugins: [guard.page, ...plugins],
		})
	} finally {
		rmSync(root, { recursive: true, force: true })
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

/** Past Vite's 4 KB inline limit, so `new URL` copies the file as an asset. */
const LARGE = `export const pad = "${"x".repeat(5000)}"`
/** A page that starts `w.ts` as a worker, beside fixture files, the stack's packages, a contract artifact and Barretenberg. */
const workerApp = (main: string, files: Record<string, string>) => ({
	"node_modules/@aztec-labs/foundation/dest/crypto/sync/index.js": "export const h = 1",
	"node_modules/@aztec-labs/noir-contracts.js/artifacts/token_contract-Token.json": '{ "name": "Token" }',
	"node_modules/@aztec-labs/noir-contracts.js/artifacts/sponsored_fpc_contract-SponsoredFPC.json": JSON.stringify({ pad: LARGE }),
	"packages/local-stack/src/accounts.ts": 'export const sender = "stack"',
	"packages/local-stack/src/stack.ts": LARGE,
	"packages/pp-env/src/index.ts": 'export const env = "env"',
	"src/data/fixtures/index.ts": 'export const fixture = "fixture"',
	"src/data/fixtures/world.ts": LARGE,
	"src/data/adapters/requests.ts": 'export const name = "requests"',
	"src/main.ts": [main, lazyImport("./data/adapters/requests.ts")].join("\n"),
	...files,
})
const FIXTURE_IN_WORKER = 'import { fixture } from "./data/fixtures/index.ts"\nconsole.log(fixture)'
const SYNC_IN_WORKER = 'import { h } from "../node_modules/@aztec-labs/foundation/dest/crypto/sync/index.js"\nconsole.log(h)'
const INLINE = 'import W from "./w.ts?worker&inline"\nnew W()'
const STARTS_ITSELF = 'import W from "./w.ts?worker"\nnew W()'
const NAMES_ITSELF = 'import Self from "./w.ts?worker"\nconsole.log(Self)'
const SESSION_FILES = {
	"src/data/adapters/session.ts": `import a from ${JSON.stringify(ARTIFACT)}\nexport const name = a.name`,
	"src/w.ts": lazyImport("./data/adapters/session.ts"),
}
const REAL_DERIVATION = join(APP_ROOT, "src", "build", "sponsored-fpc.ts")
const WORKER_REFUSED = /worker ships fixture or build-time-only code:\n {2}/

test("a real stack build passes workers that hold Barretenberg, start workers or reach the session chunk on demand", async () => {
	await expect(guardedBuild(workerApp(WORKER, { "src/w.ts": SYNC_IN_WORKER }))).resolves.toBeUndefined()
	await expect(guardedBuild(workerApp(WORKER, { "src/w.ts": NESTED, "src/v.ts": SYNC_IN_WORKER }))).resolves.toBeUndefined()
	await expect(guardedBuild(workerApp(INLINE, { "src/w.ts": NESTED, "src/v.ts": SYNC_IN_WORKER }))).resolves.toBeUndefined()
	await expect(guardedBuild(workerApp(WORKER, SESSION_FILES))).resolves.toBeUndefined()
	await expect(guardedBuild(workerApp(STARTS_ITSELF, { "src/w.ts": NAMES_ITSELF }))).resolves.toBeUndefined()
}, 60_000)

test("a real stack build fails a worker that holds fixture or build-only code, however the worker reaches it", async () => {
	const reached: [string, Record<string, string>, RegExp][] = [
		[WORKER, { "src/w.ts": FIXTURE_IN_WORKER }, /module .*src[\\/]data[\\/]fixtures[\\/]index\.ts/],
		[WORKER, { "src/w.ts": FIXTURE_IN_WORKER.replace("index.ts", "index.ts?x") }, /module .*fixtures[\\/]index\.ts\?x/],
		[WORKER, { "src/w.ts": NESTED, "src/v.ts": FIXTURE_IN_WORKER }, /module .*fixtures[\\/]index\.ts/],
		[INLINE, { "src/w.ts": FIXTURE_IN_WORKER }, /module .*fixtures[\\/]index\.ts/],
		[STARTS_ITSELF, { "src/w.ts": `${FIXTURE_IN_WORKER}\n${NAMES_ITSELF}` }, /module .*fixtures[\\/]index\.ts/],
		[
			WORKER,
			{ "src/m.ts": 'export { fixture } from "./data/fixtures/index.ts"\nexport const used = 1', "src/w.ts": SHAKEN },
			/module .*fixtures[\\/]index\.ts/,
		],
		[
			WORKER,
			{ "src/w.ts": 'console.log(new URL("./data/fixtures/world.ts", import.meta.url).href)' },
			/module .*fixtures[\\/]world\.ts/,
		],
		[
			WORKER,
			{ "src/w.ts": 'console.log(new URL("./data/fixtures/index.ts", import.meta.url).href)' },
			/w-[\w-]+\.js holds .*fixtures[\\/]index\.ts inline/,
		],
		[INLINE, { "src/w.ts": "Object.assign(globalThis, { __ppFixtures: 1 })" }, /w-[\w-]+\.js names __ppFixtures/],
		[
			WORKER,
			{ "src/w.ts": 'import { sender } from "../packages/local-stack/src/accounts.ts"\nconsole.log(sender)' },
			/module .*local-stack[\\/]src[\\/]accounts\.ts/,
		],
		[
			WORKER,
			{ "src/w.ts": 'console.log(new URL("../packages/local-stack/src/stack.ts", import.meta.url).href)' },
			/module .*local-stack[\\/]src[\\/]stack\.ts/,
		],
		[
			WORKER,
			{ "src/w.ts": 'import { env } from "../packages/pp-env/src/index.ts"\nconsole.log(env)' },
			/module .*pp-env[\\/]src[\\/]index\.ts/,
		],
		[
			WORKER,
			{
				"src/w.ts":
					'import t from "../node_modules/@aztec-labs/noir-contracts.js/artifacts/token_contract-Token.json"\nconsole.log(t.name)',
			},
			/module .*token_contract-Token\.json/,
		],
		[
			WORKER,
			{ "src/w.ts": `import a from ${JSON.stringify(ARTIFACT)}\nconsole.log(a.name)` },
			/assets\/w-[\w-]+\.js holds .*sponsored_fpc_contract-SponsoredFPC\.json/,
		],
		[
			WORKER,
			{ "src/w.ts": `import text from ${JSON.stringify(`${REAL_DERIVATION}?raw`)}\nconsole.log(text)` },
			/module .*sponsored-fpc\.ts\?raw/,
		],
		[
			WORKER,
			{
				"src/m.ts": `export { sponsoredFpcAddress } from ${JSON.stringify(`${REAL_DERIVATION}?x`)}\nexport const used = 1`,
				"src/w.ts": SHAKEN,
			},
			/module .*sponsored-fpc\.ts\?x/,
		],
	]
	for (const [main, files, leak] of reached)
		await expect(guardedBuild(workerApp(main, files)), JSON.stringify(files)).rejects.toThrow(
			new RegExp(`${WORKER_REFUSED.source}[\\s\\S]*${leak.source}`),
		)
	const page = (main: string, files: Record<string, string> = {}) => guardedBuild(workerApp(main, files))
	const pageRefused = /stack build ships fixture or build-time-only code:\n {2}/
	await expect(page('console.log(new URL("./data/fixtures/world.ts", import.meta.url).href)')).rejects.toThrow(
		new RegExp(`${pageRefused.source}module .*fixtures[\\\\/]world\\.ts`),
	)
	await expect(page('console.log(new URL("./data/fixtures/index.ts", import.meta.url).href)')).rejects.toThrow(
		new RegExp(`${pageRefused.source}assets/index-[\\w-]+\\.js holds .*fixtures[\\\\/]index\\.ts inline`),
	)
	const css = { "src/s.css": '.x { background: url("./data/fixtures/world.ts") }' }
	await expect(page('import "./s.css"', css)).rejects.toThrow(new RegExp(`${pageRefused.source}module .*fixtures[\\\\/]world\\.ts`))
	// A copied artifact reaches no chunk, so the session chunk's allowance never applies to it.
	const fpcCopy =
		'console.log(new URL("../node_modules/@aztec-labs/noir-contracts.js/artifacts/sponsored_fpc_contract-SponsoredFPC.json", import.meta.url).href)'
	await expect(page(fpcCopy)).rejects.toThrow(new RegExp(`${pageRefused.source}module .*sponsored_fpc_contract-SponsoredFPC\\.json`))
	await expect(guardedBuild(workerApp(WORKER, { "src/w.ts": fpcCopy }))).rejects.toThrow(
		new RegExp(`${WORKER_REFUSED.source}module .*sponsored_fpc_contract-SponsoredFPC\\.json`),
	)
	const derivation = {
		"src/build/sponsored-fpc.ts": "export const derived = () => 'a build-time derivation'",
		"src/w.ts": 'console.log(new URL("./build/sponsored-fpc.ts", import.meta.url).href)',
	}
	await expect(guardedBuild(workerApp(WORKER, derivation))).rejects.toThrow(/w-[\w-]+\.js holds .*build[\\/]sponsored-fpc\.ts inline/)
	// A plugin that rewrites the worker's code after the bundler wrote it still runs before the worker half.
	const rewrites: Plugin = {
		name: "rewrites",
		enforce: "post",
		generateBundle(_options, bundle) {
			for (const f of Object.values(bundle)) if (f.type === "chunk") f.code += "\nObject.assign(globalThis, { __ppFixtures: 1 })"
		},
	}
	await expect(guardedBuild(workerApp(INLINE, { "src/w.ts": SYNC_IN_WORKER }), { workerPlugins: [rewrites] })).rejects.toThrow(
		/w-[\w-]+\.js names __ppFixtures/,
	)
}, 120_000)

test("a real stack build fails a worker or script that no worker half checked, at any depth", async () => {
	const unchecked = /stack-build guard did not check these workers or scripts:\n {2}/
	const spellings = [
		WORKER,
		'new SharedWorker(new URL("./w.ts", import.meta.url), { type: "module" })',
		...["worker", "worker&inline", "worker&url", "sharedworker", "sharedworker&inline"].map(
			(q) => `import W from "./w.ts?${q}"\nconsole.log(W)`,
		),
	]
	for (const main of spellings)
		await expect(guardedBuild(workerApp(main, { "src/w.ts": SYNC_IN_WORKER }), { guardWorkers: false }), main).rejects.toThrow(
			unchecked,
		)
	const nested = { "src/w.ts": NESTED, "src/v.ts": SYNC_IN_WORKER }
	await expect(guardedBuild(workerApp(WORKER, nested), { guardWorkers: "outer" })).rejects.toThrow(/did not check [\s\S]*assets\/v-/)
	await expect(guardedBuild(workerApp(INLINE, nested), { guardWorkers: "outer" })).rejects.toThrow(/did not check [\s\S]*assets\/v-/)
	const inlineNested = { "src/w.ts": 'import V from "./v.ts?worker&inline"\nnew V()', "src/v.ts": SYNC_IN_WORKER }
	await expect(guardedBuild(workerApp(WORKER, inlineNested), { guardWorkers: "outer" })).rejects.toThrow(
		/did not check [\s\S]*v\.ts\?worker&inline/,
	)
	// A script copied by `new URL` and started indirectly never goes through Vite's worker build.
	const indirect = 'const u = new URL("./big.js", import.meta.url)\nnew Worker(u, { type: "module" })'
	await expect(guardedBuild(workerApp(indirect, { "src/big.js": `console.log(1)\n// ${"x".repeat(5000)}` }))).rejects.toThrow(
		/did not check [\s\S]*assets\/big-[\w-]+\.js/,
	)
	const emits = (fileName: string): Plugin => ({
		name: "emits",
		generateBundle() {
			this.emitFile({ type: "asset", fileName, source: "console.log(1)" })
		},
	})
	const late = guardedBuild(workerApp(WORKER, { "src/w.ts": SYNC_IN_WORKER }), { workerPlugins: [emits("assets/late.js")] })
	await expect(late).rejects.toThrow(/did not check these workers or scripts:\n {2}assets\/late\.js/)
	const upper = guardedBuild(workerApp(WORKER, { "src/w.ts": SYNC_IN_WORKER }), { plugins: [emits("assets/late.JS")] })
	await expect(upper).rejects.toThrow(/did not check these workers or scripts:\n {2}assets\/late\.JS/)
}, 120_000)

test("a stack build through a link to the app's directory reads every file where it lives, links resolved or not", async () => {
	const copied = { "src/w.ts": 'console.log(new URL("./data/fixtures/world.ts", import.meta.url).href)' }
	for (const preserveSymlinks of [false, true]) {
		const linked = { linked: true, preserveSymlinks }
		await expect(guardedBuild(workerApp(WORKER, SESSION_FILES), linked)).resolves.toBeUndefined()
		await expect(guardedBuild(workerApp(WORKER, { "src/w.ts": FIXTURE_IN_WORKER }), linked)).rejects.toThrow(WORKER_REFUSED)
		await expect(guardedBuild(workerApp(WORKER, copied), linked)).rejects.toThrow(/module .*fixtures[\\/]world\.ts/)
		await expect(guardedBuild(sessionApp(true), linked)).resolves.toBeUndefined()
		const early = requestsApp(`import { h } from ${SYNC_FROM_ADAPTER}\nexport const name = h`)
		await expect(guardedBuild(early, linked)).rejects.toThrow(/Barretenberg before it is needed:[\s\S]*statically/)
	}
	const relinked = {
		"fixtures-real/index.ts": 'export const fixture = "fixture"',
		"src/data/adapters/requests.ts": 'export const name = "requests"',
		"src/main.ts": [WORKER, lazyImport("./data/adapters/requests.ts")].join("\n"),
		"src/w.ts": FIXTURE_IN_WORKER,
	}
	const links = { "src/data/fixtures": "../../fixtures-real" }
	await expect(guardedBuild(relinked, { links })).rejects.toThrow(
		new RegExp(`${WORKER_REFUSED.source}module .*fixtures-real[\\\\/]index\\.ts`),
	)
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
		const guard = stackBuildGuard("/app").page
		const ctx = {
			getModuleIds: () => [join("/app", "src", "main.tsx")][Symbol.iterator](),
			getModuleInfo: () => ({ importedIds: [] }),
			error: (message: string): never => {
				throw new Error(message)
			},
		}
		run(guard.configResolved, ctx, { root: "/app", build: { outDir: dir }, logger: { info() {} } })
		// The bundle holds only the page; the copied file exists on disk alone, as Vite's public copy leaves it.
		const bundle = { "index.html": { type: "asset", fileName: "index.html", originalFileNames: ["index.html"], source: html } }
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
		const bundle = { "index.html": { type: "asset", fileName: "index.html", originalFileNames: ["index.html"], source: "" } }
		const guarded = (ids: string[]) => {
			const guard = stackBuildGuard("/app").page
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
	const allowed = [
		join(seal, "src", "index.ts"),
		join(seal, "src", "envelope.ts"),
		join(linked, "src", "index.ts"),
		`${join(seal, "src", "index.ts")}#x`,
	]
	const outside = [join("/repo", "packages", "sealed", "src", "testing.ts"), join(seal, "..", "other", "a.ts")]
	expect(sealLeaks([...allowed, ...outside], seal, real)).toEqual([])
	const spellings = [
		recipient,
		`\0${recipient}?commonjs-proxy`,
		`${recipient}?raw`,
		`${recipient}#x`,
		join(linked, "src", "testing.ts#x"),
	]
	const others = [join(seal, "src", "other.ts"), join(seal, "package.json"), join(seal, "envelope.ts"), join(seal, "..x")]
	expect(sealLeaks([...spellings, ...others], seal, real)).toEqual([...spellings, ...others])
	// A virtual or bare id names no file, wherever the build runs from.
	expect(sealLeaks(["\0vite/preload-helper.js", "src/testing.ts"], process.cwd())).toEqual([])
})

test("the seal guard's root is the real package, holding its entry and every client-half file", () => {
	const root = sealPackageRoot()
	expect(root.split(sep).slice(-2)).toEqual(["packages", "tee-seal"])
	for (const f of SEAL_CLIENT_HALF) expect(existsSync(join(root, f)), f).toBe(true)
})

const CLIENT = 'import { label } from "../seal/src/index.ts"\nconsole.log(label)'
const RECIPIENT = 'import { recipient } from "../seal/src/testing.ts"\nconsole.log(recipient)'
/** A module that re-exports the recipient beside a value the importer uses: the bundle tree-shakes the recipient away. */
const RE_EXPORTS = { "src/m.ts": 'export { recipient } from "../seal/src/testing.ts"\nexport const used = 1' }
const REFUSED = /beyond its client half:\n {2}.*seal[\\/]src[\\/]testing\.ts/

/**
 * Builds an app whose page entry is `main`, beside a package at `seal/` laid out like the real one, with the seal
 * guard on the page and, unless `guardWorkers` is false, on its workers (`"outer"`: the first worker build alone, not
 * those it starts). `split-` is an alias that ends inside the
 * package's name, and `linked/` a link to the package that `preserveSymlinks` leaves unresolved. Assets inline as in
 * the page's own config unless `inlineLimit` says otherwise; `seal` replaces the guard made for this app, and `plugins`
 * run after it. Returns what the guard logged.
 */
async function sealedBuild(
	main: string,
	files: Record<string, string> = {},
	{
		guardWorkers = true as boolean | "outer",
		preserveSymlinks = false,
		inlineLimit = undefined as number | undefined,
		seal = undefined as ReturnType<typeof sealGuard> | undefined,
		plugins = [] as Plugin[],
	} = {},
): Promise<string[]> {
	const dir = scratchDir("seal-build")
	try {
		const app: Record<string, string> = {
			"index.html": '<!doctype html><script type="module" src="/src/main.ts"></script>',
			"seal/src/index.ts": 'export { label } from "./envelope.ts"',
			"seal/src/envelope.ts": 'export const label = "client"',
			"seal/src/testing.ts": 'export const recipient = "for tests only, never in a page"',
			"src/main.ts": main,
			...files,
		}
		for (const [path, text] of Object.entries(app)) {
			mkdirSync(dirname(join(dir, path)), { recursive: true })
			writeFileSync(join(dir, path), `${text}\n`)
		}
		symlinkSync(join(dir, "seal"), join(dir, "linked"))
		const guard = seal ?? sealGuard(join(dir, "seal"))
		let workerBuilds = 0
		const customLogger = createLogger("silent")
		const info = vi.spyOn(customLogger, "info")
		await build({
			configFile: false,
			root: dir,
			customLogger,
			build: { outDir: join(dir, "dist"), ...(inlineLimit === undefined ? {} : { assetsInlineLimit: inlineLimit }) },
			resolve: { alias: [{ find: /^split-/, replacement: join(dir, "se") }], preserveSymlinks },
			worker: {
				format: "es",
				plugins: () => ((guardWorkers === "outer" ? workerBuilds++ === 0 : guardWorkers) ? [guard.worker()] : []),
			},
			plugins: [guard.page, ...plugins],
		})
		return info.mock.calls.map(([line]) => line)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
}

const passedWith = (workers: number) =>
	expect.stringMatching(new RegExp(`^${SEAL_GUARD_PASSED} \\(page modules \\d+, worker scripts ${workers},`))

test("a real build passes the client half and fails on any other file of the package, however the page reaches it", async () => {
	expect(await sealedBuild(CLIENT)).toContainEqual(passedWith(0))
	const reached = [
		RECIPIENT,
		'import { recipient } from "split-al/src/testing.ts"\nconsole.log(recipient)',
		'import text from "../seal/src/testing.ts?raw"\nconsole.log(text)',
		'import url from "../seal/src/testing.ts?url"\nconsole.log(url)',
		'console.log(new URL("../seal/src/testing.ts", import.meta.url).href)',
		'import "./s.css"',
	]
	const css = { "src/s.css": '.x { background: url("../seal/src/testing.ts") }' }
	for (const main of reached) await expect(sealedBuild(main, css), main).rejects.toThrow(REFUSED)
	const forced = 'console.log(new URL("../seal/src/testing.ts?inline", import.meta.url).href)'
	await expect(sealedBuild(forced, {}, { inlineLimit: 0 })).rejects.toThrow(REFUSED)
	await expect(sealedBuild(SHAKEN, RE_EXPORTS)).rejects.toThrow(REFUSED)
	const copied = sealedBuild('console.log(new URL("../seal/src/testing.ts", import.meta.url).href)', {}, { inlineLimit: 0 })
	await expect(copied).rejects.toThrow(REFUSED)
	const linked = sealedBuild(
		'import { recipient } from "../linked/src/testing.ts"\nconsole.log(recipient)',
		{},
		{ preserveSymlinks: true },
	)
	await expect(linked).rejects.toThrow(/beyond its client half:\n {2}.*linked[\\/]src[\\/]testing\.ts/)
	const hashed = 'import { recipient } from "../linked/src/testing.ts#x"\nconsole.log(recipient)'
	await expect(sealedBuild(hashed, {}, { preserveSymlinks: true })).rejects.toThrow(/linked[\\/]src[\\/]testing\.ts#x/)
	expect(await sealedBuild('import { label } from "../seal/src/index.ts#x"\nconsole.log(label)')).toContainEqual(passedWith(0))
	// The package's own documents are not its code: an ordinary file with the same bytes, inlined, passes.
	const docs = "Notes on sealing that the package keeps beside its code.\n"
	const ordinary = { "seal/docs.txt": docs, "src/ordinary.txt": docs }
	expect(await sealedBuild('console.log(new URL("./ordinary.txt", import.meta.url).href)', ordinary)).toContainEqual(passedWith(0))
}, 60_000)

test("a real build of the package's own client half, with its dependencies, passes the guard on the real package", async () => {
	const root = sealPackageRoot()
	const main = `import { sealRequest } from ${JSON.stringify(join(root, "src", "index.ts"))}\nconsole.log(sealRequest)`
	expect(await sealedBuild(main, {}, { seal: sealGuard(root) })).toContainEqual(passedWith(0))
}, 60_000)

test("a real build checks every worker, nested ones included, and fails a page whose worker skipped the guard", async () => {
	const logged = await sealedBuild(`${CLIENT}\n${WORKER}`, { "src/w.ts": CLIENT })
	expect(logged).toContainEqual(passedWith(1))
	expect(sealGuardLine(logged.join("\n"), "local", true)).toMatch(/^local: seal guard passed \(page modules \d+, worker scripts 1,/)
	expect(await sealedBuild(WORKER, { "src/w.ts": NESTED, "src/v.ts": CLIENT })).toContainEqual(passedWith(2))
	expect(await sealedBuild(STARTS_ITSELF, { "src/w.ts": `${CLIENT}\n${NAMES_ITSELF}` })).toContainEqual(passedWith(1))
	await expect(sealedBuild(STARTS_ITSELF, { "src/w.ts": `${RECIPIENT}\n${NAMES_ITSELF}` })).rejects.toThrow(REFUSED)
	const linkedWorker = { "src/w.ts": 'import { recipient } from "../linked/src/testing.ts"\nconsole.log(recipient)' }
	await expect(sealedBuild(WORKER, linkedWorker, { preserveSymlinks: true })).rejects.toThrow(/linked[\\/]src[\\/]testing\.ts/)
	const copies = { "src/w.ts": 'console.log(new URL("./dependency.js", import.meta.url).href)', "src/dependency.js": "console.log(1)" }
	await expect(sealedBuild(WORKER, copies, { inlineLimit: 0 })).rejects.toThrow(
		/seal guard did not check these workers or scripts:\n {2}assets\/dependency-[\w-]+\.js/,
	)
	await expect(sealedBuild(WORKER, { "src/w.ts": RECIPIENT })).rejects.toThrow(REFUSED)
	await expect(sealedBuild(WORKER, { ...RE_EXPORTS, "src/w.ts": SHAKEN })).rejects.toThrow(REFUSED)
	await expect(sealedBuild(WORKER, { "src/w.ts": NESTED, "src/v.ts": RECIPIENT })).rejects.toThrow(REFUSED)
	const inlineNested = { "src/w.ts": 'import V from "./v.ts?worker&inline"\nnew V()', "src/v.ts": CLIENT }
	await expect(sealedBuild(WORKER, inlineNested, { guardWorkers: "outer" })).rejects.toThrow(
		/seal guard did not check [\s\S]*v\.ts\?worker&inline/,
	)
	const unguarded = sealedBuild(WORKER, { "src/w.ts": CLIENT }, { guardWorkers: false })
	await expect(unguarded).rejects.toThrow(/did not check these workers or scripts:\n {2}assets\/w-/)
	for (const query of ["worker&inline", "sharedworker&inline", "worker"]) {
		const main = `import W from "./w.ts?${query}"\nnew W()`
		expect(await sealedBuild(main, { "src/w.ts": CLIENT }), query).toContainEqual(passedWith(query === "worker" ? 1 : 0))
		await expect(sealedBuild(main, { "src/w.ts": RECIPIENT }), query).rejects.toThrow(REFUSED)
		const skipped = sealedBuild(main, { "src/w.ts": CLIENT }, { guardWorkers: false })
		await expect(skipped, query).rejects.toThrow(/did not check these workers or scripts:\n {2}.*src[\\/]w\.ts\?/)
	}
	const late: Plugin = {
		name: "late",
		enforce: "post",
		generateBundle() {
			this.emitFile({ type: "asset", fileName: "assets/late.js", source: "console.log(1)" })
		},
	}
	await expect(sealedBuild(CLIENT, {}, { plugins: [late] })).rejects.toThrow(
		/did not check these workers or scripts:\n {2}assets\/late\.js/,
	)
}, 60_000)

test("check:stack-build takes the seal guard's line, and refuses a missing one or a stack-mode build that checked no worker", () => {
	const line = (workers: number) => sealReport(9, workers, 3)
	expect(sealGuardLine(`built\n  ${line(5)}\ndone`, "local", true)).toBe(`local: ${line(5)}`)
	expect(sealGuardLine(line(0), "fixture", false)).toBe(`fixture: ${line(0)}`)
	expect(() => sealGuardLine("built", "remote", true)).toThrow("the remote build passed but the seal guard never reported")
	expect(() => sealGuardLine(line(0), "testnet", true)).toThrow("the testnet build's seal guard checked no worker")
	for (const spoof of [SEAL_GUARD_PASSED, `dist/assets/${SEAL_GUARD_PASSED}-abc.js  0.02 kB`, `${line(5)} and more`])
		expect(() => sealGuardLine(spoof, "local", false), spoof).toThrow("the local build passed but the seal guard never reported")
})

/** What a watch build reports: each build's end, or its error. */
interface Watching {
	on(event: "event", listener: (e: { code: string; error?: Error; result?: { close(): unknown } }) => void): unknown
	close(): Promise<void>
}

test("a watch rebuild after a page-only edit passes both guards, though Vite reuses the worker it built the first time", async () => {
	const dir = scratchDir("seal-watch")
	let watcher: Watching | undefined
	const page = `${CLIENT}\n${WORKER}\n${lazyImport("./data/adapters/requests.ts")}`
	try {
		const app = {
			"index.html": '<!doctype html><script type="module" src="/src/main.ts"></script>',
			"seal/src/index.ts": 'export const label = "client"',
			"src/data/adapters/requests.ts": 'export const name = "requests"',
			"src/main.ts": page,
			"src/w.ts": CLIENT,
		}
		for (const [path, text] of Object.entries(app)) {
			mkdirSync(dirname(join(dir, path)), { recursive: true })
			writeFileSync(join(dir, path), `${text}\n`)
		}
		const seal = sealGuard(join(dir, "seal"))
		const stack = stackBuildGuard(dir)
		const ends: string[] = []
		watcher = (await build({
			configFile: false,
			root: dir,
			logLevel: "silent",
			build: { outDir: join(dir, "dist"), watch: {} },
			worker: { format: "es", plugins: () => [stack.worker(), seal.worker()] },
			plugins: [seal.page, stack.page],
		})) as unknown as Watching
		watcher.on("event", (e) => {
			if (e.code === "BUNDLE_END") ends.push("built")
			if (e.code === "ERROR") ends.push(`failed: ${e.error?.message}`)
			e.result?.close()
		})
		// A watcher may rebuild more than once for one write; every build must pass.
		await vi.waitFor(() => expect(ends.length).toBeGreaterThan(0), { timeout: 20_000 })
		const before = ends.length
		writeFileSync(join(dir, "src", "main.ts"), `${page}\nconsole.log("edited")\n`)
		await vi.waitFor(() => expect(ends.length).toBeGreaterThan(before), { timeout: 20_000 })
		expect(ends.filter((e) => e !== "built")).toEqual([])
	} finally {
		await watcher?.close()
		rmSync(dir, { recursive: true, force: true })
	}
}, 60_000)

/** The names of the plugins after `name` in `plugins` whose generateBundle is ordered "post", so runs after it. */
function postOrderedAfter(plugins: readonly Plugin[], name: string): string[] {
	const at = plugins.findIndex((p) => p.name === name)
	expect(at, name).toBeGreaterThan(-1)
	return plugins
		.slice(at + 1)
		.filter((p) => {
			const hook = p.generateBundle
			return typeof hook === "object" && hook !== null && "order" in hook && hook.order === "post"
		})
		.map((p) => p.name)
}

test("in the page's own config, for the page and its workers, no generateBundle ordered post runs after the seal guard's", async () => {
	const work = scratchDir("config-order")
	onTestFinished(() => rmSync(work, { recursive: true, force: true }))
	writeFileSync(join(work, "manifest.json"), JSON.stringify(MANIFEST))
	const wallets = { PP_WEB_WALLETS: "http://127.0.0.1:40101/?profile=plain" }
	const handle = resolvePackageAsset("@pp/e2e-kit", "fixtures/build-artifacts/handle.json", { from: import.meta.url })
	// Each mode, its variables, and whether its data comes from a stack.
	const modes: [string, Record<string, string>, boolean][] = [
		["production", {}, false],
		["testnet", { PP_DEPLOYMENT: join(APP_ROOT, "src", "build", "fixtures", "testnet-own.json") }, true],
		["sandbox", { ...wallets, PP_SANDBOX_ARTIFACTS: dirname(handle) }, false],
		["sandbox", { ...wallets, PP_DATA: "stack", PP_STACK_MANIFEST: join(work, "manifest.json") }, true],
	]
	for (const [mode, env, stack] of modes) {
		// The config reads its target from the environment: only this mode's variables are set.
		for (const key of Object.keys(process.env)) if (key.startsWith("PP_")) vi.stubEnv(key, undefined)
		for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value)
		try {
			const config = await resolveConfig({ configFile: join(APP_ROOT, "vite.config.ts"), logLevel: "silent" }, "build", mode)
			expect(postOrderedAfter(config.plugins, "pp:seal-guard"), mode).toEqual([])
			const worker = await config.worker.plugins([])
			expect(postOrderedAfter(worker.plugins, "pp:seal-guard-worker"), mode).toEqual([])
			expect(
				worker.plugins.some((p) => p.name === "pp:stack-build-guard-worker"),
				mode,
			).toBe(stack)
		} finally {
			vi.unstubAllEnvs()
		}
	}
}, 60_000)
