import { expect, test } from "bun:test"
import { dirname, join } from "node:path"
import { bareSpec, edgesOf, fakeRepo, liveRepo, type Repo, reached, unresolvedEdges } from "./import-graph"

/**
 * The local stack's enclave registry registers any key against mock attestation contracts, and the dev enclave key
 * is public, so neither may be in reach of a path that deploys to a public chain. bridge-core's `local-tee` is the
 * one module that deploys the mocks and registers the key, and `@pp/tee-signer` holds the key. This walks the imports
 * of every non-test source of the testnet and sepolia-fork packages (what the walk follows, and what it does not, is
 * in `import-graph.ts`) and refuses either module in reach, a reached file naming a mock contract or the key, and an
 * import the walk cannot follow. The local signer, which starts the enclave's test entry, its HTTP front and the policy
 * suites' kit are refused in reach the same way. The HTTP front answers a web page on this machine, so it is also kept
 * out of what an enclave image, a page's envelope or the wire format loads, and out of every testnet source: none of
 * those, tests included, reaches it, names it in a string, or imports anything the walk cannot follow.
 */
const LOCAL_TEE = "packages/bridge-core/scripts/deploy/local-tee.ts"
const TEE_SIGNER = "packages/tee-signer/"
const STACK_SUPPORT = "packages/bridge-core/test/integration/stack/support/"
const HTTP_FRONT = "packages/bridge-core/scripts/local-signer-http.ts"
const LOCAL_ONLY = [LOCAL_TEE, "packages/bridge-core/scripts/local-signer.ts", HTTP_FRONT, `${STACK_SUPPORT}policy-kit.ts`]
const FRONT_FREE = ["packages/tee-enclave/", "packages/tee-policy/", "packages/tee-seal/", "packages/bridge-spec/", "packages/testnet/src/"]
const LOCAL_ONLY_DIRS = [TEE_SIGNER, "packages/tee-enclave/src/testing/"]
/** The dev-key-signed S1 the policy suites once used, which nothing may import again. */
const STAND_IN_S1 = `${STACK_SUPPORT}stand-in-s1.ts`
const PUBLIC_PATHS = ["packages/testnet/", "packages/sepolia-fork/"]

/**
 * The files that may name a mock, by full path, each only to recognise its runtime. One loses that while it names any
 * word of `SENDS`; every other check holds for it, so it may still reach nothing local-only nor name the dev key.
 */
const RECOGNISERS: Record<string, string> = {
	// The pin reader the canary and the wallet check an enclave with: it takes a mock's runtime on chain 31337 over loopback only.
	"packages/bridge-core/src/client/tee-pin.ts": "the pin reader",
	// The runtimes, as lengths, hashes and immutable offsets, that reader checks each contract's code against.
	"packages/bridge-core/src/client/expected-code.json": "the pin reader's code table",
}
/**
 * Words a file that deploys, signs or sends would carry, a JSON-RPC method's included: `\b` finds no boundary after the
 * `_` of `eth_sendTransaction`, so `_` opens a word too.
 */
const SENDS =
	/(?:\b|_)(deployContract|deployEvm|writeContract|sendTransaction|sendRawTransaction|signTransaction|createWalletClient|privateKeyToAccount|bytecode|creationCode|initCode)\b/
const MOCKS = ["MockNitroValidator", "MockCertManager"]

/** The dev key as `@pp/tee-signer` declares it, or undefined when the declaration no longer matches. */
const devKey = (repo: Repo) => /DEV_ENCLAVE_KEY: Hex = "(0x[0-9a-f]{64})"/.exec(repo.read(`${TEE_SIGNER}src/index.ts`))?.[1]

/** The dev encryption point's coordinates as `@pp/tee-signer` declares them, or [] when the declaration no longer matches. */
const devPoint = (repo: Repo) =>
	/DEV_ENCLAVE_ENC_POINT = \{\s*x: "0x([0-9a-f]{64})",\s*y: "0x([0-9a-f]{64})"/.exec(repo.read(`${TEE_SIGNER}src/index.ts`))?.slice(1) ??
	[]

/** What the non-test sources under `dir` reach of the mock registry or the dev key, or cannot be followed to. */
export function leaks(repo: Repo, dir: string): string[] {
	const secrets = [devKey(repo) ?? "the dev key", ...devPoint(repo)]
	const files = [...reached(repo, dir)]
	const named = (f: string) => {
		const text = repo.read(f)
		const recognises = Object.hasOwn(RECOGNISERS, f) && !SENDS.test(text)
		return [...(recognises ? [] : MOCKS), ...secrets].filter((name) => text.includes(name))
	}
	return [
		...files
			.filter((f) => LOCAL_ONLY.includes(f) || LOCAL_ONLY_DIRS.some((d) => f.startsWith(d)))
			.map((f) => `${f} is in reach of ${dir}`),
		...files.flatMap((f) => named(f).map((name) => `${f} names ${name}`)),
		...unresolvedEdges(repo, files),
	]
}

/**
 * Where the sources under each of `FRONT_FREE`, tests included, reach the HTTP front, name it in a string, or import
 * what the walk cannot follow.
 */
export function frontReach(repo: Repo): string[] {
	const name = HTTP_FRONT.slice(HTTP_FRONT.lastIndexOf("/") + 1, -".ts".length)
	return FRONT_FREE.flatMap((dir) => {
		const files = [...reached(repo, dir, { tests: true })]
		return [
			...(files.includes(HTTP_FRONT) ? [`${HTTP_FRONT} is in reach of ${dir}`] : []),
			...files.filter((f) => f.startsWith(dir) && repo.read(f).includes(name)).map((f) => `${f} names ${name}`),
			...unresolvedEdges(repo, files),
		]
	})
}

/** Every source that imports `target`, or a relative path to it that no longer resolves. */
export function importersOf(repo: Repo, target: string): string[] {
	const stem = target.replace(/\.tsx?$/, "")
	const dangling = (f: string, spec: string) => spec.startsWith(".") && join(dirname(f), spec).replace(/\.(m?js|tsx?)$/, "") === stem
	return repo.sources.filter((f) =>
		edgesOf(repo, f).some((e) => e.target === target || (e.target === undefined && dangling(f, bareSpec(e.spec)))),
	)
}

test("leaks flags the signer, a mock named in reach and an import the walk cannot follow", () => {
	const key = `0x${"ab".repeat(32)}`
	const x = "ef".repeat(32)
	const repo = fakeRepo({
		"packages/tee-signer/package.json": JSON.stringify({ name: "@pp/tee-signer", exports: { ".": "./src/index.ts" } }),
		"packages/tee-signer/src/index.ts": `export const DEV_ENCLAVE_KEY: Hex = "${key}"\nexport const DEV_ENCLAVE_ENC_POINT = {\n\tx: "0x${x}",\n\ty: "0x${"cd".repeat(32)}",\n}`,
		"packages/testnet/src/cli.ts": `import "./a"\nimport "@pp/missing"\nexport const p = "${x}"`,
		"packages/testnet/src/a.ts": `import "@pp/tee-signer"\nimport "./gone"\nimport "../../bridge-core/scripts/local-signer"\nexport const v = "MockCertManager"`,
		"packages/bridge-core/scripts/local-signer.ts": "export const s = 1",
		"packages/testnet/src/cli.test.ts": `import "../../bridge-core/scripts/deploy/local-tee"`,
	})
	expect(leaks(repo, "packages/testnet/").sort()).toEqual([
		"packages/bridge-core/scripts/local-signer.ts is in reach of packages/testnet/",
		"packages/tee-signer/src/index.ts is in reach of packages/testnet/",
		`packages/tee-signer/src/index.ts names ${key}`,
		`packages/tee-signer/src/index.ts names ${"cd".repeat(32)}`,
		`packages/tee-signer/src/index.ts names ${x}`,
		"packages/testnet/src/a.ts imports ./gone, which the walk cannot resolve",
		"packages/testnet/src/a.ts names MockCertManager",
		"packages/testnet/src/cli.ts imports @pp/missing, which the walk cannot resolve",
		`packages/testnet/src/cli.ts names ${x}`,
	])
})

test("leaks lets the pin reader and its code table name a mock, and only while they send nothing and reach nothing local-only", () => {
	const [pin, table] = Object.keys(RECOGNISERS) as [string, string]
	const base = {
		"packages/testnet/src/cli.ts": `import "../../bridge-core/src/client/tee-pin"`,
		[pin]: `import "./expected-code.json"\nexport const known = ["MockNitroValidator", "MockCertManager"]`,
		[table]: `{ "MockCertManager": { "localOnly": true } }`,
		[LOCAL_TEE]: "export const deploy = 1",
	}
	expect(leaks(fakeRepo(base), "packages/testnet/")).toEqual([])
	const third = {
		...base,
		"packages/testnet/src/cli.ts": `import "../../bridge-core/src/client/tee-pin"\nexport const m = "MockCertManager"`,
	}
	expect(leaks(fakeRepo(third), "packages/testnet/")).toEqual(["packages/testnet/src/cli.ts names MockCertManager"])
	const named = [`${pin} names MockCertManager`, `${pin} names MockNitroValidator`]
	for (const send of [
		"export const go = (w: { writeContract(): void }) => w.writeContract()",
		`export const raw = { method: "eth_sendRawTransaction" }`,
		`export const tx = { method: "eth_sendTransaction" }`,
		`import { createWalletClient } from "viem"`,
		`import { privateKeyToAccount } from "viem/accounts"`,
		"export const sign = (a: { signTransaction(): void }) => a.signTransaction()",
	])
		expect(leaks(fakeRepo({ ...base, [pin]: `${base[pin]}\n${send}` }), "packages/testnet/").sort(), send).toEqual(named)
	const local = { ...base, [pin]: `import "../../scripts/deploy/local-tee"\n${base[pin]}` }
	expect(leaks(fakeRepo(local), "packages/testnet/")).toEqual([`${LOCAL_TEE} is in reach of packages/testnet/`])
})

test("frontReach flags the HTTP front reached, by any path and from a test, or named, and an import the walk cannot follow", () => {
	const repo = fakeRepo({
		"packages/bridge-core/package.json": JSON.stringify({
			name: "@pp/bridge-core",
			exports: { "./front": "./scripts/local-signer-http.ts" },
		}),
		[HTTP_FRONT]: "export const front = 1",
		"packages/bridge-core/scripts/local-signer.ts": `export const start = () => import("./local-signer-http")`,
		"packages/tee-enclave/src/x.test.ts": `import "../../bridge-core/scripts/local-signer-http"`,
		"packages/tee-policy/src/x.ts": `import "../../bridge-core/scripts/local-signer"`,
		"packages/tee-seal/src/x.ts": `export const host = "../../bridge-core/scripts/local-signer-http.ts"`,
		"packages/bridge-spec/src/x.ts": `import "./gone"`,
		"packages/testnet/src/cli.ts": `import "@pp/bridge-core/front"`,
		"packages/testnet/src/clean.ts": "export const c = 1",
		"packages/local-stack/src/up.ts": `import "../../bridge-core/scripts/local-signer-http"`,
	})
	expect(frontReach(repo).sort()).toEqual([
		`${HTTP_FRONT} is in reach of packages/tee-enclave/`,
		`${HTTP_FRONT} is in reach of packages/tee-policy/`,
		`${HTTP_FRONT} is in reach of packages/testnet/src/`,
		"packages/bridge-spec/src/x.ts imports ./gone, which the walk cannot resolve",
		"packages/tee-enclave/src/x.test.ts names local-signer-http",
		"packages/tee-seal/src/x.ts names local-signer-http",
	])
})

const live = liveRepo()

test("the testnet and sepolia-fork packages reach neither the mock enclave registry nor the dev enclave key", () => {
	expect(devKey(live)).toBeDefined()
	expect(devPoint(live)).toHaveLength(2)
	for (const dir of PUBLIC_PATHS) expect(leaks(live, dir), dir).toEqual([])
})

test("the walk sees the local stack reach both, through bridge-core's export", () => {
	const stack = reached(live, "packages/local-stack/src/")
	expect(stack.has(LOCAL_TEE)).toBe(true)
	expect([...stack].some((f) => f.startsWith(TEE_SIGNER))).toBe(true)
})

test("the stand-in S1 is gone and nothing imports it; importersOf sees an importer, with or without the file", () => {
	expect(live.fileAt(STAND_IN_S1)).toBeUndefined()
	expect(importersOf(live, STAND_IN_S1)).toEqual([])
	const user = "packages/bridge-core/test/integration/stack/policy.stack.test.ts"
	const files = {
		"packages/bridge-core/package.json": JSON.stringify({ name: "@pp/bridge-core" }),
		[user]: `import "./support/stand-in-s1"\nimport "./support/stand-in-s1-kit"`,
	}
	expect(importersOf(fakeRepo({ ...files, [STAND_IN_S1]: "export const s1 = 1" }), STAND_IN_S1)).toEqual([user])
	expect(importersOf(fakeRepo(files), STAND_IN_S1)).toEqual([user])
	expect(importersOf(fakeRepo({ ...files, [user]: `import "./support/stand-in-s1-kit"` }), STAND_IN_S1)).toEqual([])
})

test("nothing an enclave image, a page's envelope, the wire format or testnet loads reaches the HTTP front, which the local signer loads", () => {
	expect(live.fileAt(HTTP_FRONT)).toBe(HTTP_FRONT)
	expect(edgesOf(live, "packages/bridge-core/scripts/local-signer.ts").map((e) => e.target)).toContain(HTTP_FRONT)
	for (const dir of FRONT_FREE) expect(reached(live, dir, { tests: true }).size, dir).toBeGreaterThan(0)
	expect(frontReach(live)).toEqual([])
})
