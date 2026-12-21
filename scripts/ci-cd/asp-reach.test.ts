import { describe, expect, test } from "bun:test"
import { fakeRepo, liveRepo, type Repo, reached, SOURCE, TEST } from "./import-graph"

/**
 * A ragequit never consults the ASP: no source of the policy or the enclave runtime loads the ASP module, directly or
 * through another file, except through a gateway named here. A gateway calls the module only on the screened path of
 * S1, and a run-time test shows that a ragequit or a claim makes no call into it.
 */
const ASP = "packages/tee-policy/src/asp.ts"
export const ASP_CALLERS: readonly string[] = ["packages/tee-policy/src/screened.ts"]
const ROOTS = ["packages/tee-policy/src/", "packages/tee-enclave/src/"]

export function aspReachers(repo: Repo, callers: readonly string[] = ASP_CALLERS): string[] {
	return repo.sources
		.filter((f) => ROOTS.some((r) => f.startsWith(r)) && SOURCE.test(f) && !TEST.test(f) && f !== ASP && !callers.includes(f))
		.filter((f) => reached(repo, f, { stopAt: callers }).has(ASP))
		.map((f) => `${f} loads ${ASP}`)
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
