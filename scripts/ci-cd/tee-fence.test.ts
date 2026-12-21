import { describe, expect, test } from "bun:test"
import { isBuiltin } from "node:module"
import { dirname, join, posix } from "node:path"
import {
	bareSpec,
	DEP_SECTIONS,
	dependencyTarget,
	type Edge,
	edgesOf,
	type Manifest,
	fakeRepo,
	liveRepo,
	namesWorkspace,
	type Repo,
	reached,
	SOURCE,
	unresolvedEdges,
} from "./import-graph"
import { SPEC_FILES } from "./enclave-closure"

/**
 * The enclave's code stays apart. `@pp/tee-policy` is the verification set an enclave runs and a wallet can run too, so
 * nothing it loads imports a Node or Bun module, the enclave runtime or the in-process signer. `@pp/tee-enclave` is the
 * runtime one image holds, so no other manifest (the root's included) depends on it, no source outside it (tests and
 * `scripts/` included) loads its files, and what its runtime sources load stays inside it and `@pp/tee-policy`. What the
 * walk follows, and what it does not, is in `import-graph.ts`; an import it cannot follow in either package's reach
 * fails the fence. A spawned path is one the walk cannot follow, so a source naming an enclave file in a string is
 * checked apart, against `PATH_LOADS`. `@pp/tee-seal` is the client half of the enclave's envelope that a wallet page
 * bundles, so its sources load nothing beyond themselves and npm packages, and no Node or Bun module.
 * `@pp/tee-seal/testing`, the recipient half a test holds in an enclave's place, is loaded only by end-to-end specs, the
 * enclave's parity test and tee-seal's own tests, and nothing else names it. No source imports by a path that skips
 * package resolution, so these rules see every file a workspace lends.
 */
const POLICY = "packages/tee-policy/"
const SEAL_SRC = "packages/tee-seal/src/"
const POLICY_SRC = "packages/tee-policy/src/"
const SPEC_NAME = "@pp/bridge-spec"
const ENCLAVE = "packages/tee-enclave/"
const SIGNER = "packages/tee-signer/"
const ENCLAVE_NAME = "@pp/tee-enclave"
const RUNTIME_SECTIONS = ["dependencies", "optionalDependencies", "peerDependencies"] as const
/** What rule 3 lets the enclave's runtime sections name. */
const ENCLAVE_MAY_NAME = new Set([ENCLAVE_NAME, "@pp/tee-policy"])

/**
 * The sources outside the enclave allowed to name one of its files by path, as a spawn or a `new URL` does, and the
 * files each names. Only a file under `TESTING`, which the image deletes, may be named.
 */
const PATH_LOADS: Readonly<Record<string, readonly string[]>> = {
	"packages/bridge-core/scripts/local-signer.ts": ["tee-enclave/src/testing/mock-enclave.ts"],
}
const TESTING = "tee-enclave/src/testing/"
/**
 * A quoted string naming an enclave source. The scan is textual, so a quoted name inside a comment counts too, which
 * errs toward a listing; a bare name in a comment does not.
 */
const QUOTED_ENCLAVE_PATH = /["'`][^"'`\n]*?(tee-enclave\/src\/[\w./-]+)[^"'`\n]*["'`]/g
/** The CI-gating sources that name enclave files as data they check, never to run; each must still name one. */
const PATH_DATA: readonly string[] = [
	"scripts/ci-cd/asp-reach.test.ts",
	"scripts/ci-cd/behavior-gating.test.ts",
	"scripts/ci-cd/enclave-closure.test.ts",
	"scripts/ci-cd/enclave-closure.ts",
	"scripts/ci-cd/enclave-image.test.ts",
	"scripts/ci-cd/local-tee.test.ts",
	"scripts/ci-cd/tee-fence.test.ts",
	"scripts/ci-cd/vendored-provenance.test.ts",
]

/** Each enclave file `file` names in a string. */
const enclavePathsIn = (repo: Repo, file: string) => [...repo.read(file).matchAll(QUOTED_ENCLAVE_PATH)].map((m) => m[1] as string)

/** The enclave files sources name by path beyond `PATH_LOADS`, and the listed ones that are not under `TESTING`. */
export function pathConsumers(
	repo: Repo,
	allowed: Readonly<Record<string, readonly string[]>> = PATH_LOADS,
	data: readonly string[] = PATH_DATA,
): string[] {
	const named = repo.sources
		.filter((f) => !f.startsWith(ENCLAVE) && !data.includes(f))
		.flatMap((file) =>
			enclavePathsIn(repo, file)
				.filter((path) => !(allowed[file] ?? []).includes(path))
				.map((path) => `${file} names ${path} by path`),
		)
	const shipped = Object.entries(allowed).flatMap(([file, paths]) =>
		paths.filter((p) => !p.startsWith(TESTING)).map((p) => `${file} may name ${p}, which the image keeps`),
	)
	return [...named, ...shipped]
}

const forbiddenInPolicy = (spec: string) =>
	isBuiltin(spec) || spec.startsWith("bun:") || ["tee-enclave", "tee-signer"].some((n) => namesWorkspace(spec, n))

/**
 * Rule 1: what `@pp/tee-policy` loads that a pure verification set must not, or that the walk cannot check, and what
 * its sources load beyond themselves and `SPEC_FILES`.
 */
export function policyProblems(repo: Repo): string[] {
	const files = [...reached(repo, POLICY)]
	const named = (f: string) => [POLICY_SRC, ENCLAVE, SIGNER].some((d) => f.startsWith(d)) || SPEC_FILES.includes(f)
	const beyond = [...reached(repo, POLICY_SRC)].filter((f) => !named(f))
	return [
		...files.filter((f) => f.startsWith(ENCLAVE) || f.startsWith(SIGNER)).map((f) => `${f} is in reach of ${POLICY}`),
		...beyond.map((f) => `${f} is in reach of ${POLICY_SRC} and is neither a policy source nor one of SPEC_FILES`),
		...files
			.filter((f) => SOURCE.test(f))
			.flatMap((file) =>
				edgesOf(repo, file)
					.filter(({ spec }) => forbiddenInPolicy(spec))
					.map(({ spec }) => `${file} imports ${spec}`),
			),
		...unresolvedEdges(repo, files),
	]
}

/** Rule 4: what `@pp/tee-seal`'s sources load beyond themselves, and any Node or Bun import or unfollowed one among them. */
export function sealProblems(repo: Repo): string[] {
	const files = [...reached(repo, SEAL_SRC)]
	return [
		...files.filter((f) => !f.startsWith(SEAL_SRC)).map((f) => `${f} is in reach of ${SEAL_SRC}`),
		...files.flatMap((file) =>
			edgesOf(repo, file)
				.filter(({ spec }) => isBuiltin(spec) || spec.startsWith("bun:"))
				.map(({ spec }) => `${file} imports ${spec}`),
		),
		...unresolvedEdges(repo, files),
	]
}

const SEAL_TESTING = "packages/tee-seal/src/testing.ts"
const SEAL_TESTING_LOADERS = [
	/^apps\/web\/e2e\/[^/]+\.spec\.ts$/,
	/^packages\/tee-enclave\/src\/seal-parity\.test\.ts$/,
	/^packages\/tee-seal\/src\/[^/]+\.test\.ts$/,
]

const SEAL_DIR = "packages/tee-seal"
const SEAL_NAME = "@pp/tee-seal"
const FENCE = "scripts/ci-cd/tee-fence.test.ts"
const mayLoadSealTesting = (f: string) => SEAL_TESTING_LOADERS.some((r) => r.test(f))

/**
 * Rule 5: every source but an end-to-end spec, the enclave's parity test and tee-seal's own tests that loads its test
 * recipient, or loads one of those files and so the recipient through it.
 */
export function sealTestingConsumers(repo: Repo): string[] {
	return repo.sources
		.filter((f) => !mayLoadSealTesting(f))
		.flatMap((file) =>
			edgesOf(repo, file)
				.filter(({ target }) => target !== undefined && (target === SEAL_TESTING || mayLoadSealTesting(target)))
				.map(({ spec }) => `${file} imports ${spec}`),
		)
}

/**
 * Rule 6: every import, in any source, of an absolute path, a file URL or a relative path through `node_modules`. Each
 * reaches a file around package resolution, the one place a workspace's exports decide what it lends.
 */
export function pathBypasses(repo: Repo): string[] {
	const around = (spec: string) =>
		spec.startsWith("/") || spec.startsWith("file:") || (spec.startsWith(".") && /(^|\/)node_modules(\/|$)/.test(spec))
	return repo.sources.flatMap((file) =>
		edgesOf(repo, file)
			.filter(({ spec }) => around(spec))
			.map(({ spec }) => `${file} imports ${spec}, a path that skips package resolution`),
	)
}

/** `tee-seal`, then `testing` later in the same string or line, however the path between them is spelled. */
const NAMES_SEAL_TESTING = /tee-seal\b[^\n"'`]*?\btesting/i
/** The manifest fields a resolver reads to map a specifier to a file: Bun's, Vite's and TypeScript's. */
const RESOLUTION_FIELDS = [
	"exports",
	"imports",
	"main",
	"module",
	"browser",
	"jsnext:main",
	"jsnext",
	"react-native",
	"types",
	"typings",
	"typesVersions",
] as const
/** tee-seal's resolution fields as reviewed: the client half at `.`, the test recipient only at `./testing`. */
const SEAL_RESOLUTION = { exports: { ".": "./src/index.ts", "./testing": "./src/testing.ts" } }
const resolution = (m: Manifest) =>
	JSON.stringify(Object.fromEntries(RESOLUTION_FIELDS.flatMap((f) => (f in m ? [[f, (m as Record<string, unknown>)[f]]] : []))))

/**
 * Rule 7: what reaches the test recipient without an import the walk sees. A string naming it in any source but the
 * loaders, tee-seal, configs and this fence (a literal path); any config naming tee-seal at all (an alias, a `paths`
 * entry); any other manifest whose resolution fields name tee-seal, or that names the recipient elsewhere; a dependency
 * on `@pp/tee-seal` under another name; and tee-seal's own resolution fields once they differ from `SEAL_RESOLUTION`.
 */
export function sealTestingNamed(repo: Repo): string[] {
	const configs = new Set(repo.configs)
	const sources = repo.sources
		.filter((f) => !f.startsWith(`${SEAL_DIR}/`) && f !== FENCE && !configs.has(f) && !mayLoadSealTesting(f))
		.filter((f) => NAMES_SEAL_TESTING.test(repo.read(f)))
		.map((f) => `${f} names the test recipient`)
	const named = repo.configs.filter((f) => /tee-seal/i.test(repo.read(f))).map((f) => `${f} names tee-seal`)
	const manifests = [".", ...repo.workspaces.filter((d) => d !== SEAL_DIR)].flatMap((d) => {
		const m = repo.manifest(d)
		const file = posix.join(d, "package.json")
		if (/tee-seal/i.test(resolution(m))) return [`${file} resolves a specifier into tee-seal`]
		return NAMES_SEAL_TESTING.test(JSON.stringify(m)) ? [`${file} names the test recipient`] : []
	})
	const aliases = [".", ...repo.workspaces].flatMap((d) =>
		dependencies(repo, d, DEP_SECTIONS, (target, key) => target === SEAL_NAME && key !== SEAL_NAME).map(
			(line) => `${line} names ${SEAL_NAME} under another name`,
		),
	)
	const pinned = resolution(repo.manifest(SEAL_DIR)) === JSON.stringify(SEAL_RESOLUTION)
	const own = pinned
		? []
		: [`${SEAL_DIR}/package.json resolves imports other than as reviewed; check what it lends, then SEAL_RESOLUTION`]
	return [...sources, ...named, ...manifests, ...aliases, ...own]
}

/** The dependencies in `sections` of the manifest in `dir` that `keep` holds for, as `<manifest> <section> "<key>": "<value>"`. */
const dependencies = (
	repo: Repo,
	dir: string,
	sections: readonly (typeof DEP_SECTIONS)[number][],
	keep: (target: string, key: string, value: string) => boolean,
) =>
	sections.flatMap((s) =>
		Object.entries(repo.manifest(dir)[s] ?? {})
			.filter(([key, value]) => keep(dependencyTarget(repo, dir, key, value), key, value))
			.map(([key, value]) => `${posix.join(dir, "package.json")} ${s} "${key}": "${value}"`),
	)

/** Whether an import of `file` lands in the enclave, a relative one by its path even when no file is there. */
function loadsEnclave(file: string, { spec, target }: Edge): boolean {
	const path = target ?? (spec.startsWith(".") ? join(dirname(file), bareSpec(spec)) : "")
	return namesWorkspace(spec, "tee-enclave") || `${path}/`.startsWith(ENCLAVE)
}

/** Rule 2: every other manifest's dependency on, and every other source's import of, `@pp/tee-enclave`. */
export function enclaveConsumers(repo: Repo): string[] {
	const others = [".", ...repo.workspaces.filter((d) => `${d}/` !== ENCLAVE)]
	const declared = others.flatMap((d) =>
		dependencies(repo, d, DEP_SECTIONS, (target, key) => key === ENCLAVE_NAME || target === ENCLAVE_NAME).map(
			(line) => `${line} names ${ENCLAVE_NAME}`,
		),
	)
	const imported = repo.sources
		.filter((f) => !f.startsWith(ENCLAVE))
		.flatMap((file) =>
			edgesOf(repo, file)
				.filter((edge) => loadsEnclave(file, edge))
				.map(({ spec }) => `${file} imports ${spec}`),
		)
	return [...declared, ...imported]
}

const local = (target: string, key: string, value: string) =>
	target.startsWith("@pp/") || key.startsWith("@pp/") || /^(workspace|link|file):/.test(value)

/**
 * Rule 3: whatever `@pp/tee-enclave` declares or loads beyond itself, `@pp/tee-policy` and `SPEC_FILES`, any workspace
 * but `@pp/bridge-spec` that `@pp/tee-policy` declares at runtime, or a load the walk cannot check.
 */
export function enclaveReach(repo: Repo): string[] {
	const declared = dependencies(
		repo,
		ENCLAVE.slice(0, -1),
		RUNTIME_SECTIONS,
		(target, key, value) => local(target, key, value) && !ENCLAVE_MAY_NAME.has(target),
	).map((line) => `${line} names a workspace other than itself and @pp/tee-policy`)
	const policyDeclared = dependencies(
		repo,
		POLICY.slice(0, -1),
		RUNTIME_SECTIONS,
		(target, key, value) => local(target, key, value) && target !== SPEC_NAME,
	).map((line) => `${line} names a workspace other than ${SPEC_NAME}`)
	const files = [...reached(repo, ENCLAVE)]
	const strays = files
		.filter((f) => !f.startsWith(ENCLAVE) && !f.startsWith(POLICY_SRC) && !SPEC_FILES.includes(f))
		.map((f) => `${f} is in reach of ${ENCLAVE}`)
	return [...declared, ...policyDeclared, ...strays, ...unresolvedEdges(repo, files)]
}

describe("the fence's checks catch a violation", () => {
	const manifest = (name: string, extra: object = {}) => JSON.stringify({ name, exports: { "./x": "./src/x.ts" }, ...extra })
	const base = {
		"package.json": JSON.stringify({ name: "root", devDependencies: { typescript: "6.0.3" } }),
		"packages/tee-policy/package.json": manifest("@pp/tee-policy"),
		"packages/tee-policy/src/x.ts": `import { z } from "zod"\nexport const x = z`,
		"packages/tee-enclave/package.json": manifest(ENCLAVE_NAME, { dependencies: { "@pp/tee-policy": "workspace:*" } }),
		"packages/tee-enclave/src/x.ts": `import { x } from "@pp/tee-policy/x"\nimport { Worker } from "node:worker_threads"\nexport { x, Worker }`,
		"packages/tee-enclave/src/x.test.ts": `import { x } from "./x"\nexport { x }`,
		"packages/tee-signer/package.json": manifest("@pp/tee-signer"),
		"packages/tee-signer/src/x.ts": "export const k = 1",
		"packages/other/package.json": manifest("@pp/other", {
			exports: { "./x": "./src/x.ts", "./nested": { browser: null, default: { bun: "./src/x.ts" } }, "./*": "./src/*.ts" },
		}),
		"packages/other/src/x.ts": "export const o = 1",
		"packages/legacy/package.json": JSON.stringify({ name: "@pp/legacy", main: "./src/x.ts" }),
		"apps/web/package.json": manifest("@pp/web"),
		"apps/web/src/main.ts": `import { x } from "@pp/tee-policy/x"\nimport { o } from "@pp/other/nested"\nexport { x, o }`,
		"scripts/check.ts": `import { x } from "../packages/tee-policy/src/x"\nexport { x }`,
		"packages/tee-seal/package.json": JSON.stringify({ name: SEAL_NAME, ...SEAL_RESOLUTION }),
		"packages/tee-seal/src/x.ts": `import { CipherSuite } from "@hpke/core"\nimport { y } from "./y"\nexport { CipherSuite, y }`,
		"packages/tee-seal/src/y.ts": "export const y = 1",
		"packages/tee-seal/src/testing.ts": `import { y } from "./y"\nexport const t = y`,
		"packages/tee-seal/src/x.test.ts": `import { test } from "bun:test"\nimport { t } from "./testing"\ntest("t", () => t)`,
		"apps/web/e2e/seal.spec.ts": `import { t } from "@pp/tee-seal/testing"\nexport { t }`,
		"packages/tee-enclave/src/seal-parity.test.ts": `import { t } from "@pp/tee-seal/testing"\nexport { t }`,
	}

	test("a clean layout passes every rule, nested export conditions followed", () => {
		const repo = fakeRepo(base)
		expect(reached(repo, "apps/web/")).toContain("packages/other/src/x.ts")
		expect([
			...policyProblems(repo),
			...enclaveConsumers(repo),
			...enclaveReach(repo),
			...sealProblems(repo),
			...sealTestingConsumers(repo),
			...pathBypasses(repo),
			...sealTestingNamed(repo),
		]).toEqual([])
	})

	test("rule 5: the page, any other package, a non-spec e2e file or tee-seal's own sources loading the test recipient", () => {
		const repo = fakeRepo({
			...base,
			"apps/web/src/main.ts": `import { t } from "@pp/tee-seal/testing"\nexport { t }`,
			"apps/web/e2e/support.ts": `export { t } from "@pp/tee-seal/testing"`,
			"apps/web/e2e/nested/deep.spec.ts": `import "@pp/tee-seal/testing"`,
			"packages/other/src/x.test.ts": `import { t } from "../../tee-seal/src/testing"\nexport { t }`,
			"packages/tee-enclave/src/other.test.ts": `import "@pp/tee-seal/testing"`,
			"packages/tee-seal/src/x.ts": `import { t } from "./testing"\nexport { t }`,
			"packages/tee-seal/src/x.config.ts": `import { t } from "./testing"\nexport { t }`,
			"apps/web/src/q.ts": `import { t } from "../../../packages/tee-seal/src/testing.ts?v=1"\nexport { t }`,
			"packages/e2e-kit/test-wallet/q.ts": `import { t } from "@pp/tee-seal/testing#x"\nexport { t }`,
			"packages/other/src/s.ts": `import { t } from "../../tee-seal/src/testing.ts/"\nexport { t }`,
			"scripts/s.ts": `import { t } from "../packages/tee-seal/src/testing.ts/?v=1"\nexport { t }`,
		})
		expect(sealTestingConsumers(repo).sort()).toEqual([
			"apps/web/e2e/nested/deep.spec.ts imports @pp/tee-seal/testing",
			"apps/web/e2e/support.ts imports @pp/tee-seal/testing",
			"apps/web/src/main.ts imports @pp/tee-seal/testing",
			"apps/web/src/q.ts imports ../../../packages/tee-seal/src/testing.ts?v=1",
			"packages/e2e-kit/test-wallet/q.ts imports @pp/tee-seal/testing#x",
			"packages/other/src/s.ts imports ../../tee-seal/src/testing.ts/",
			"packages/other/src/x.test.ts imports ../../tee-seal/src/testing",
			"packages/tee-enclave/src/other.test.ts imports @pp/tee-seal/testing",
			"packages/tee-seal/src/x.config.ts imports ./testing",
			"packages/tee-seal/src/x.ts imports ./testing",
			"scripts/s.ts imports ../packages/tee-seal/src/testing.ts/?v=1",
		])
	})

	test("rule 5 follows every spelling Bun loads: a link on the way, a climb above the root, a case variant, an allowed file", () => {
		const repo = fakeRepo(
			{
				...base,
				"packages/e2e-kit/test-wallet/n.ts": `import { t } from "../node_modules/@pp/tee-seal/src/testing.ts"\nexport { t }`,
				"apps/web/src/up.ts": `import "../../../../repo/packages/tee-seal/src/testing.ts"`,
				"apps/web/src/l.ts": `import "./alias.ts"`,
				"apps/web/src/c.ts": `import "../../../packages/tee-seal/src/Testing.ts"`,
				"apps/web/src/via.ts": `import "../e2e/seal.spec.ts"`,
			},
			{
				"packages/e2e-kit/node_modules/@pp/tee-seal": "packages/tee-seal",
				"../repo": ".",
				"apps/web/src/alias.ts": "packages/tee-seal/src/testing.ts",
			},
		)
		expect(sealTestingConsumers(repo).sort()).toEqual([
			"apps/web/src/c.ts imports ../../../packages/tee-seal/src/Testing.ts",
			"apps/web/src/l.ts imports ./alias.ts",
			"apps/web/src/up.ts imports ../../../../repo/packages/tee-seal/src/testing.ts",
			"apps/web/src/via.ts imports ../e2e/seal.spec.ts",
			"packages/e2e-kit/test-wallet/n.ts imports ../node_modules/@pp/tee-seal/src/testing.ts",
		])
	})

	test("the walk reads a trailing slash as Bun does: a directory's index, or the file it names", () => {
		const repo = fakeRepo({
			...base,
			"packages/other/src.ts": "export const sibling = 1",
			"packages/other/src/index.ts": "export const i = 1",
			"packages/other/src/d.ts": "export const d = 1",
			"packages/other/src/d/index.ts": "export const i = 1",
			"packages/other/src/w.ts": [
				`import "./d/"`,
				`import "./d"`,
				`import "./d.ts/"`,
				`import "./"`,
				`import "@pp/other/x/"`,
				`import "./d.js/"`,
				`import "././d.js/"`,
				`import "./w/"`,
			].join("\n"),
		})
		expect(edgesOf(repo, "packages/other/src/w.ts").map((e) => e.target)).toEqual([
			"packages/other/src/d/index.ts",
			"packages/other/src/d.ts",
			"packages/other/src/d.ts",
			"packages/other/src/index.ts",
			undefined,
			"packages/other/src/d.ts",
			"packages/other/src/d.ts",
			undefined,
		])
	})

	test("rule 6: an import by absolute path, by file URL, or by a relative path through node_modules", () => {
		const repo = fakeRepo({
			...base,
			"apps/web/src/a.ts": `import "/srv/repo/packages/tee-seal/src/testing.ts"`,
			"apps/web/src/f.ts": `import "file:///srv/repo/packages/tee-seal/src/testing.ts"`,
			"scripts/n.ts": `import "../node_modules/zod/index.js"`,
			"packages/other/src/ok.ts": `import "zod"\nimport "./x"\nimport "#data"`,
		})
		const around = (file: string, spec: string) => `${file} imports ${spec}, a path that skips package resolution`
		expect(pathBypasses(repo).sort()).toEqual([
			around("apps/web/src/a.ts", "/srv/repo/packages/tee-seal/src/testing.ts"),
			around("apps/web/src/f.ts", "file:///srv/repo/packages/tee-seal/src/testing.ts"),
			around("scripts/n.ts", "../node_modules/zod/index.js"),
		])
	})

	test("rule 7: a config string, a manifest entry or a dependency alias that names the test recipient", () => {
		const repo = fakeRepo({
			...base,
			"apps/web/vite.config.ts": `export default { resolve: { alias: { "#t": "../../packages/tee-seal/src/Testing.ts" } } }`,
			"packages/other/package.json": manifest("@pp/other", { imports: { "#t": "@pp/tee-seal/testing" } }),
			"apps/web/package.json": manifest("@pp/web", { devDependencies: { seal: "workspace:@pp/tee-seal" } }),
			"packages/tee-seal/package.json": manifest("@pp/tee-seal", {
				exports: { ".": { browser: "./src/testing.ts", default: "./src/x.ts" }, "./testing": "./src/testing.ts" },
			}),
		})
		expect(sealTestingNamed(repo).sort()).toEqual([
			`apps/web/package.json devDependencies "seal": "workspace:@pp/tee-seal" names @pp/tee-seal under another name`,
			"apps/web/vite.config.ts names tee-seal",
			"packages/other/package.json resolves a specifier into tee-seal",
			"packages/tee-seal/package.json resolves imports other than as reviewed; check what it lends, then SEAL_RESOLUTION",
		])
	})

	test("rule 7 fails closed: any spelling in a string, any config naming tee-seal, any change to tee-seal's resolution", () => {
		const repo = fakeRepo({
			...base,
			"apps/web/src/s.ts": `export const p = "../../../packages/tee-seal/src/./testing.ts"`,
			"apps/web/tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "#t/*": ["../../packages/tee-seal/src/*"] } } }),
			"packages/other/package.json": manifest("@pp/other", { imports: { "#t/*": "@pp/tee-seal/*" } }),
			"packages/tee-seal/package.json": manifest("@pp/tee-seal", {
				exports: { ".": "./src/x.ts", "./x/*": "./src/*.ts", "./testing": "./src/testing.ts" },
				main: "./src/testing.ts",
			}),
		})
		expect(sealTestingNamed(repo).sort()).toEqual([
			"apps/web/src/s.ts names the test recipient",
			"apps/web/tsconfig.json names tee-seal",
			"packages/other/package.json resolves a specifier into tee-seal",
			"packages/tee-seal/package.json resolves imports other than as reviewed; check what it lends, then SEAL_RESOLUTION",
		])
	})

	test("rule 4: a Node or Bun import, a workspace file, or an import the walk cannot follow, in tee-seal's reach", () => {
		const repo = fakeRepo({
			...base,
			"packages/tee-seal/src/y.ts": [
				`import { webcrypto } from "node:crypto"`,
				`import { dlopen } from "bun:ffi"`,
				`import { o } from "@pp/other/x"`,
				`import "./gone"`,
				"export const y = [webcrypto, dlopen, o]",
			].join("\n"),
		})
		expect(sealProblems(repo).sort()).toEqual([
			"packages/other/src/x.ts is in reach of packages/tee-seal/src/",
			"packages/tee-seal/src/y.ts imports ./gone, which the walk cannot resolve",
			"packages/tee-seal/src/y.ts imports bun:ffi",
			"packages/tee-seal/src/y.ts imports node:crypto",
		])
	})

	test("the walk takes an export's first matching condition and follows literal import() and require()", () => {
		const repo = fakeRepo({
			"packages/other/package.json": JSON.stringify({
				name: "@pp/other",
				exports: { "./c": { browser: "./src/w.ts", node: "./src/n.ts", bun: "./src/b.ts" } },
			}),
			"packages/other/src/w.ts": "",
			"packages/other/src/n.ts": "",
			"packages/other/src/b.ts": "",
			"packages/other/src/d.ts": "",
			"packages/other/src/r.ts": "",
			"apps/web/package.json": JSON.stringify({ name: "@pp/web" }),
			"apps/web/src/main.ts": `import "@pp/other/c"\nexport const d = import("../../../packages/other/src/d")\nexport const r = require("../../../packages/other/src/r")`,
		})
		expect([...reached(repo, "apps/web/")].sort()).toEqual([
			"apps/web/src/main.ts",
			"packages/other/src/d.ts",
			"packages/other/src/n.ts",
			"packages/other/src/r.ts",
		])
	})

	test("rule 1: a Node, Bun or enclave import, or one the walk cannot follow, anywhere in the policy's reach", () => {
		const repo = fakeRepo({
			...base,
			"packages/tee-policy/src/x.ts": [
				`import "./y"`,
				`import "./z.mjs"`,
				`import { k } from "@pp/tee-signer/x"`,
				`import "@pp/other/wild"`,
				`import "@pp/other"`,
				`import "@pp/legacy"`,
				`import "./gone"`,
				`import "./asset.wasm?url"`,
				"export const x = k",
			].join("\n"),
			"packages/tee-policy/src/y.ts": `import { readFileSync } from "fs"\nimport { Database } from "bun:sqlite"\nexport { readFileSync, Database }`,
			"packages/tee-policy/src/z.mts": `import { readFileSync } from "node:fs"\nexport { readFileSync }`,
			"packages/tee-policy/src/y.test.ts": `import { test } from "bun:test"\ntest("t", () => {})`,
		})
		const unresolved = (spec: string) => `packages/tee-policy/src/x.ts imports ${spec}, which the walk cannot resolve`
		expect(policyProblems(repo).sort()).toEqual([
			unresolved("./asset.wasm?url"),
			unresolved("./gone"),
			unresolved("@pp/legacy"),
			unresolved("@pp/other"),
			unresolved("@pp/other/wild"),
			"packages/tee-policy/src/x.ts imports @pp/tee-signer/x",
			"packages/tee-policy/src/y.ts imports bun:sqlite",
			"packages/tee-policy/src/y.ts imports fs",
			"packages/tee-policy/src/z.mts imports node:fs",
			"packages/tee-signer/src/x.ts is in reach of packages/tee-policy/",
		])
	})

	test("rule 1: a bridge-spec file outside SPEC_FILES, or a fixture, in the reach of the policy's sources", () => {
		const repo = fakeRepo({
			...base,
			"packages/bridge-spec/package.json": manifest(SPEC_NAME, {
				exports: { "./cosign": "./src/cosign.ts", "./aztec": "./src/aztec/index.ts" },
			}),
			"packages/bridge-spec/src/cosign.ts": "export const c = 1",
			"packages/bridge-spec/src/aztec/index.ts": "export const a = 1",
			"packages/tee-policy/src/x.ts": `import { c } from "@pp/bridge-spec/cosign"\nimport { a } from "@pp/bridge-spec/aztec"\nexport const x = [c, a]`,
			"packages/tee-policy/fixtures/w.ts": `import { a } from "@pp/bridge-spec/aztec"\nexport { a }`,
			"packages/tee-policy/src/y.ts": `import { v } from "../fixtures/v"\nexport { v }`,
			"packages/tee-policy/fixtures/v.ts": "export const v = 1",
		})
		expect(policyProblems(repo).sort()).toEqual([
			"packages/bridge-spec/src/aztec/index.ts is in reach of packages/tee-policy/src/ and is neither a policy source nor one of SPEC_FILES",
			"packages/tee-policy/fixtures/v.ts is in reach of packages/tee-policy/src/ and is neither a policy source nor one of SPEC_FILES",
		])
	})

	test("rule 2: another manifest, the root's included, or another source, tests and scripts included, that names the enclave", () => {
		const repo = fakeRepo({
			...base,
			"package.json": JSON.stringify({
				name: "root",
				devDependencies: { x: `workspace:${ENCLAVE_NAME}`, z: "file:packages/tee-enclave", zod: "catalog:" },
			}),
			"apps/web/package.json": manifest("@pp/web", { devDependencies: { [ENCLAVE_NAME]: "workspace:*" } }),
			"packages/other/package.json": manifest("@pp/other", { dependencies: { y: "workspace:../tee-enclave" } }),
			"apps/web/src/main.ts": `import { x } from "@pp/tee-enclave/x"\nexport { x }`,
			"packages/other/src/x.ts": `export { x } from "../../tee-enclave/src/x"`,
			"packages/other/src/x.test.ts": `import { x } from "@pp/tee-enclave/x"\nexport { x }`,
			"scripts/check.ts": `import "../packages/tee-enclave/src/gone"`,
			"packages/other/src/q.ts": `import "@pp/tee-enclave?v=1"`,
			"scripts/q.ts": `import "../packages/tee-enclave?v=1"`,
		})
		expect(enclaveConsumers(repo).sort()).toEqual([
			`apps/web/package.json devDependencies "@pp/tee-enclave": "workspace:*" names @pp/tee-enclave`,
			"apps/web/src/main.ts imports @pp/tee-enclave/x",
			`package.json devDependencies "x": "workspace:@pp/tee-enclave" names @pp/tee-enclave`,
			`package.json devDependencies "z": "file:packages/tee-enclave" names @pp/tee-enclave`,
			`packages/other/package.json dependencies "y": "workspace:../tee-enclave" names @pp/tee-enclave`,
			"packages/other/src/q.ts imports @pp/tee-enclave?v=1",
			"packages/other/src/x.test.ts imports @pp/tee-enclave/x",
			"packages/other/src/x.ts imports ../../tee-enclave/src/x",
			"scripts/check.ts imports ../packages/tee-enclave/src/gone",
			"scripts/q.ts imports ../packages/tee-enclave?v=1",
		])
	})

	test("rule 2, by path: a source, a CI script included unless it is data, names an enclave file in a string only when listed and the image deletes it", () => {
		const repo = fakeRepo({
			...base,
			"packages/other/src/spawn.ts": `const e = new URL("../../tee-enclave/src/main.ts", import.meta.url)\nexport { e }`,
			"packages/other/src/host.ts": `spawn("bun", ["packages/tee-enclave/src/testing/stand-in.ts"])`,
			"packages/other/src/note.ts": "// mirrors yarn-project/tee-enclave/src/rpc.ts\nexport const n = 1",
			"packages/other/src/quoted.ts": `// see "tee-enclave/src/rpc.ts"\nexport const q = 1`,
			"scripts/ci-cd/list.ts": `export const F = ["packages/tee-enclave/src/rpc.ts"]`,
			"scripts/ci-cd/run.ts": `spawn("bun", ["packages/tee-enclave/src/main.ts"])`,
		})
		const data = ["scripts/ci-cd/list.ts"]
		expect(pathConsumers(repo, {}, data).sort()).toEqual([
			"packages/other/src/host.ts names tee-enclave/src/testing/stand-in.ts by path",
			"packages/other/src/quoted.ts names tee-enclave/src/rpc.ts by path",
			"packages/other/src/spawn.ts names tee-enclave/src/main.ts by path",
			"scripts/ci-cd/run.ts names tee-enclave/src/main.ts by path",
		])
		const listed = {
			"packages/other/src/host.ts": ["tee-enclave/src/testing/stand-in.ts"],
			"packages/other/src/quoted.ts": ["tee-enclave/src/rpc.ts"],
			"packages/other/src/spawn.ts": ["tee-enclave/src/main.ts"],
			"scripts/ci-cd/run.ts": ["tee-enclave/src/main.ts"],
		}
		expect(pathConsumers(repo, listed, data)).toEqual([
			"packages/other/src/quoted.ts may name tee-enclave/src/rpc.ts, which the image keeps",
			"packages/other/src/spawn.ts may name tee-enclave/src/main.ts, which the image keeps",
			"scripts/ci-cd/run.ts may name tee-enclave/src/main.ts, which the image keeps",
		])
	})

	test("rule 3: an enclave dependency, alias or load beyond itself and the policy, or a load the walk cannot follow", () => {
		const repo = fakeRepo({
			...base,
			"packages/tee-enclave/package.json": manifest(ENCLAVE_NAME, {
				dependencies: {
					"@pp/other": "workspace:*",
					"@pp/tee-policy": "workspace:@pp/other",
					x: "workspace:../tee-signer",
					y: "npm:@pp/other@0.1.0",
					zod: "catalog:",
				},
				optionalDependencies: { "@pp/tee-policy": "file:vendor/other" },
				devDependencies: { "@pp/tee-signer": "workspace:*" },
			}),
			"packages/tee-enclave/src/x.ts": `import { o } from "@pp/other/x"\nimport "@pp/missing"\nimport "./gone"\nimport "../../tee-signer/src/x"\nexport { o }`,
			"packages/tee-enclave/src/y.ts": `import { f } from "../../tee-policy/fixtures/f"\nexport { f }`,
			"packages/tee-policy/fixtures/f.ts": "export const f = 1",
		})
		const names = (entry: string) =>
			`packages/tee-enclave/package.json dependencies ${entry} names a workspace other than itself and @pp/tee-policy`
		expect(enclaveReach(repo).sort()).toEqual([
			"packages/other/src/x.ts is in reach of packages/tee-enclave/",
			names(`"@pp/other": "workspace:*"`),
			names(`"@pp/tee-policy": "workspace:@pp/other"`),
			names(`"x": "workspace:../tee-signer"`),
			names(`"y": "npm:@pp/other@0.1.0"`),
			`packages/tee-enclave/package.json optionalDependencies "@pp/tee-policy": "file:vendor/other" names a workspace other than itself and @pp/tee-policy`,
			"packages/tee-enclave/src/x.ts imports ./gone, which the walk cannot resolve",
			"packages/tee-enclave/src/x.ts imports @pp/missing, which the walk cannot resolve",
			"packages/tee-policy/fixtures/f.ts is in reach of packages/tee-enclave/",
			"packages/tee-signer/src/x.ts is in reach of packages/tee-enclave/",
		])
	})

	test("rule 3: SPEC_FILES in the enclave's reach pass, and the policy declares no workspace but bridge-spec at runtime", () => {
		const repo = fakeRepo({
			...base,
			"packages/bridge-spec/package.json": manifest(SPEC_NAME, { exports: { "./cosign": "./src/cosign.ts" } }),
			"packages/bridge-spec/src/cosign.ts": "export const c = 1",
			"packages/tee-policy/package.json": manifest("@pp/tee-policy", {
				dependencies: { [SPEC_NAME]: "workspace:*", "@pp/other": "workspace:*", zod: "catalog:" },
				devDependencies: { "@pp/tee-signer": "workspace:*" },
			}),
			"packages/tee-policy/src/x.ts": `import { c } from "@pp/bridge-spec/cosign"\nexport const x = c`,
		})
		expect(enclaveReach(repo)).toEqual([
			`packages/tee-policy/package.json dependencies "@pp/other": "workspace:*" names a workspace other than ${SPEC_NAME}`,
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

	test("no other manifest or source depends on or loads @pp/tee-enclave", () => {
		expect(enclaveConsumers(repo)).toEqual([])
	})

	test("no source outside the enclave names one of its files by path, beyond PATH_LOADS, and each listed path is still named", () => {
		expect(pathConsumers(repo)).toEqual([])
		for (const [file, paths] of Object.entries(PATH_LOADS)) expect(enclavePathsIn(repo, file), file).toEqual(paths)
		for (const file of PATH_DATA) expect(enclavePathsIn(repo, file).length, file).toBeGreaterThan(0)
	})

	test("@pp/tee-enclave declares and loads no workspace but itself and @pp/tee-policy", () => {
		expect(enclaveReach(repo)).toEqual([])
	})

	test("@pp/tee-seal loads nothing beyond its own sources and npm packages, and no Node or Bun module", () => {
		expect(reached(repo, SEAL_SRC).size).toBeGreaterThan(0)
		expect(sealProblems(repo)).toEqual([])
	})

	test("only end-to-end specs, the enclave's parity test and tee-seal's own tests load @pp/tee-seal/testing", () => {
		expect(repo.sources).toContain(SEAL_TESTING)
		expect(repo.configs).toEqual(expect.arrayContaining(["bunfig.toml", "apps/web/tsconfig.json", "apps/web/vite.config.ts"]))
		expect(sealTestingConsumers(repo)).toEqual([])
		expect(sealTestingNamed(repo)).toEqual([])
	})

	test("no source imports by absolute path, file URL or a relative path through node_modules", () => {
		expect(pathBypasses(repo)).toEqual([])
	})

	test("SPEC_FILES is exactly what the policy's sources load from bridge-spec, so the image copies no file it never runs", () => {
		expect([...reached(repo, POLICY_SRC)].filter((f) => !f.startsWith(POLICY_SRC)).sort()).toEqual([...SPEC_FILES].sort())
	})
})
