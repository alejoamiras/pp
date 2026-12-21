import { describe, expect, test } from "bun:test"
import { edgesOf, fakeRepo, liveRepo, type Repo, reached, SOURCE, TEST } from "./import-graph"

/**
 * A ragequit never consults the ASP: no source of the policy or the enclave runtime loads the ASP module, directly or
 * through another file, except through a gateway named here. Each gateway has one importer, which calls it only on the
 * screened path of S1 and exports only the names listed for it, so nothing of the gateway passes on. A run-time test
 * (`packages/tee-policy/src/asp-calls.test.ts`) shows that a ragequit, a claim or a settle makes no call into it.
 */
const ASP = "packages/tee-policy/src/asp.ts"
export const GATEWAYS: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
	"packages/tee-policy/src/screened.ts": { "packages/tee-policy/src/validity.ts": ["checkValidity"] },
}
const ROOTS = ["packages/tee-policy/src/", "packages/tee-enclave/src/"]
const scanner = new Bun.Transpiler({ loader: "ts" })

/**
 * Whether `scan` can list every name `code` exports: it lists none for a bare `export * from`. The transpiler's output
 * drops comments and prints each such export on a line of its own, so no spelling of one hides from the check.
 */
const listable = (code: string) => !/^export \* from /m.test(scanner.transformSync(code))

const runtimeSources = (repo: Repo) => repo.sources.filter((f) => ROOTS.some((r) => f.startsWith(r)) && SOURCE.test(f) && !TEST.test(f))

export function aspReachers(repo: Repo, callers: readonly string[] = Object.keys(GATEWAYS)): string[] {
	return runtimeSources(repo)
		.filter((f) => f !== ASP && !callers.includes(f))
		.filter((f) => reached(repo, f, { stopAt: callers }).has(ASP))
		.map((f) => `${f} loads ${ASP}`)
}

/** Each source that imports a gateway it is not named for, and each named importer whose exports are not its list. */
export function gatewayLeaks(repo: Repo, gateways: typeof GATEWAYS = GATEWAYS): string[] {
	return Object.entries(gateways).flatMap(([gateway, importers]) => {
		const named = Object.keys(importers)
		const strays = runtimeSources(repo)
			.filter((f) => !named.includes(f) && edgesOf(repo, f).some((e) => e.target === gateway))
			.map((f) => `${f} imports ${gateway}, which only ${named.join(", ")} may`)
		const passed = Object.entries(importers)
			.filter(
				([f, names]) => !listable(repo.read(f)) || scanner.scan(repo.read(f)).exports.sort().join() !== [...names].sort().join(),
			)
			.map(([f, names]) => `${f} exports other than ${names.join(", ")}`)
		return [...strays, ...passed]
	})
}

describe("the ASP module's reach", () => {
	const repo = (settle: string) =>
		fakeRepo({
			"packages/tee-policy/package.json": JSON.stringify({ name: "@pp/tee-policy", exports: { "./asp": "./src/asp.ts" } }),
			"packages/tee-policy/src/asp.ts": "export const check = 1",
			"packages/tee-policy/src/asp.test.ts": `import { check } from "./asp"\nexport { check }`,
			"packages/tee-policy/src/via.ts": `import { check } from "./asp"\nexport { check }`,
			"packages/tee-policy/src/settle.ts": settle,
			"packages/tee-enclave/package.json": JSON.stringify({ name: "@pp/tee-enclave" }),
			"packages/tee-enclave/src/methods.ts": `import { s } from "../../tee-policy/src/settle"\nexport { s }`,
		})

	test("names every source that loads it, through another file or a workspace export, and passes the gateways", () => {
		expect(aspReachers(repo("export const s = 1"), ["packages/tee-policy/src/via.ts"])).toEqual([])
		// A gateway carries the screened-only contract, so what loads the module only through one is not named.
		expect(aspReachers(repo(`import "./via"\nexport const s = 1`), ["packages/tee-policy/src/via.ts"])).toEqual([])
		expect(aspReachers(repo(`import "./via"\nexport const s = 1`), [])).toEqual([
			"packages/tee-policy/src/via.ts loads packages/tee-policy/src/asp.ts",
			"packages/tee-policy/src/settle.ts loads packages/tee-policy/src/asp.ts",
			"packages/tee-enclave/src/methods.ts loads packages/tee-policy/src/asp.ts",
		])
		expect(
			aspReachers(repo(`import { check } from "@pp/tee-policy/asp"\nexport const s = check`), ["packages/tee-policy/src/via.ts"]),
		).toEqual([
			"packages/tee-policy/src/settle.ts loads packages/tee-policy/src/asp.ts",
			"packages/tee-enclave/src/methods.ts loads packages/tee-policy/src/asp.ts",
		])
	})

	test("in the live repository, no policy or enclave source loads it but through a gateway", () => {
		expect(aspReachers(liveRepo())).toEqual([])
	})
})

describe("a gateway's importers", () => {
	const VIA = "packages/tee-policy/src/via.ts"
	const CHECK = "packages/tee-policy/src/check.ts"
	const gateways = { [VIA]: { [CHECK]: ["checkAll"] } }
	const repo = (check: string, settle: string) =>
		fakeRepo({
			"packages/tee-policy/package.json": JSON.stringify({ name: "@pp/tee-policy" }),
			"packages/tee-policy/src/asp.ts": "export const aspCall = 1",
			[VIA]: `import { aspCall } from "./asp"\nexport const viaCall = aspCall`,
			[CHECK]: check,
			"packages/tee-policy/src/via.test.ts": `import { viaCall } from "./via"\nexport { viaCall }`,
			"packages/tee-policy/src/settle.ts": settle,
		})
	const guarded = `import { viaCall } from "./via"\nexport const checkAll = (screened: boolean) => screened && viaCall`

	test("names a source that imports a gateway it is not named for, and a named one whose exports are not its list", () => {
		expect(gatewayLeaks(repo(guarded, `import { checkAll } from "./check"\nexport const s = checkAll`), gateways)).toEqual([])
		expect(gatewayLeaks(repo(guarded, `import { viaCall } from "./via"\nexport const s = viaCall`), gateways)).toEqual([
			`packages/tee-policy/src/settle.ts imports ${VIA}, which only ${CHECK} may`,
		])
		const unlisted = [
			`${guarded}\nexport { viaCall } from "./via"`,
			`import { viaCall as checked } from "./via"\nexport const checkAll = 1\nexport { checked }`,
			// A bare star export adds names no scan lists, so its exports cannot be checked against the list.
			`${guarded}\nexport * from "./via"`,
			`${guarded}; export*from "./via"`,
			`${guarded}\nexport /* c */ * from "./via"`,
			`${guarded}\nexport * // c\nfrom "./via"`,
			`${guarded}\nexport default viaCall`,
		]
		for (const check of unlisted)
			expect(gatewayLeaks(repo(check, `import { checked } from "./check"\nexport const s = checked`), gateways)).toHaveLength(1)
	})

	test("in the live repository, only the screened path's one caller imports the gateway, and passes nothing of it on", () => {
		expect(gatewayLeaks(liveRepo())).toEqual([])
	})
})
