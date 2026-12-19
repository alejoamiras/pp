import { expect, test } from "bun:test"
import { fakeRepo, liveRepo, type Repo, reached, unresolvedEdges } from "./import-graph"

/**
 * The local stack's enclave registry registers any key against mock attestation contracts, and the dev enclave key
 * is public, so neither may be in reach of a path that deploys to a public chain. bridge-core's `local-tee` is the
 * one module that deploys the mocks and registers the key, and `@pp/tee-signer` holds the key. This walks the imports
 * of every non-test source of the testnet and sepolia-fork packages (what the walk follows, and what it does not, is
 * in `import-graph.ts`) and refuses either module in reach, a reached file naming a mock contract or the key, and an
 * import the walk cannot follow.
 */
const LOCAL_TEE = "packages/bridge-core/scripts/deploy/local-tee.ts"
const TEE_SIGNER = "packages/tee-signer/"
const PUBLIC_PATHS = ["packages/testnet/", "packages/sepolia-fork/"]

/** The dev key as `@pp/tee-signer` declares it, or undefined when the declaration no longer matches. */
const devKey = (repo: Repo) => /DEV_ENCLAVE_KEY: Hex = "(0x[0-9a-f]{64})"/.exec(repo.read(`${TEE_SIGNER}src/index.ts`))?.[1]

/** The dev encryption point's coordinates as `@pp/tee-signer` declares them, or [] when the declaration no longer matches. */
const devPoint = (repo: Repo) =>
	/DEV_ENCLAVE_ENC_POINT = \{\s*x: "0x([0-9a-f]{64})",\s*y: "0x([0-9a-f]{64})"/.exec(repo.read(`${TEE_SIGNER}src/index.ts`))?.slice(1) ??
	[]

/** What the non-test sources under `dir` reach of the mock registry or the dev key, or cannot be followed to. */
export function leaks(repo: Repo, dir: string): string[] {
	const named = ["MockNitroValidator", "MockCertManager", devKey(repo) ?? "the dev key", ...devPoint(repo)]
	const files = [...reached(repo, dir)]
	return [
		...files.filter((f) => f === LOCAL_TEE || f.startsWith(TEE_SIGNER)).map((f) => `${f} is in reach of ${dir}`),
		...files.flatMap((f) => named.filter((name) => repo.read(f).includes(name)).map((name) => `${f} names ${name}`)),
		...unresolvedEdges(repo, files),
	]
}

test("leaks flags the signer, a mock named in reach and an import the walk cannot follow", () => {
	const key = `0x${"ab".repeat(32)}`
	const x = "ef".repeat(32)
	const repo = fakeRepo({
		"packages/tee-signer/package.json": JSON.stringify({ name: "@pp/tee-signer", exports: { ".": "./src/index.ts" } }),
		"packages/tee-signer/src/index.ts": `export const DEV_ENCLAVE_KEY: Hex = "${key}"\nexport const DEV_ENCLAVE_ENC_POINT = {\n\tx: "0x${x}",\n\ty: "0x${"cd".repeat(32)}",\n}`,
		"packages/testnet/src/cli.ts": `import "./a"\nimport "@pp/missing"\nexport const p = "${x}"`,
		"packages/testnet/src/a.ts": `import "@pp/tee-signer"\nimport "./gone"\nexport const v = "MockCertManager"`,
		"packages/testnet/src/cli.test.ts": `import "../../bridge-core/scripts/deploy/local-tee"`,
	})
	expect(leaks(repo, "packages/testnet/").sort()).toEqual([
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
