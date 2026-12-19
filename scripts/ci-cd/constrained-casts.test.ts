import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

/**
 * A `Constrained<T>` certifies that a value was checked against a constrained root, so only `@pp/tee-policy`'s three
 * brand functions may cast into it. Any other `as Constrained<…>` (including through `unknown`) in a workspace source
 * would mint the certificate without the check.
 */
const ROOT = join(import.meta.dir, "..", "..")
const BRAND_MODULE = "packages/tee-policy/src/constrained.ts"
const CAST = /\bas\s+Constrained\s*</

export const castsOutsideBrand = (files: Record<string, string>) =>
	Object.entries(files)
		.filter(([path, text]) => path !== BRAND_MODULE && CAST.test(text))
		.map(([path]) => path)

test("castsOutsideBrand flags a cast anywhere but the brand module", () => {
	const files = {
		[BRAND_MODULE]: "return value as Constrained<T>",
		"packages/tee-policy/src/ok.ts": "const r: Constrained<Fr> = markConstrained(x, 'root')",
		"packages/tee-policy/src/bad.ts": "const r = x as unknown as Constrained<Fr>",
		"packages/web/src/bad.ts": "const r = x as  Constrained <Fr>",
	}
	expect(castsOutsideBrand(files)).toEqual(["packages/tee-policy/src/bad.ts", "packages/web/src/bad.ts"])
})

test("only the brand module casts into Constrained", () => {
	const listed = Bun.spawnSync(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "packages", "apps"], {
		cwd: ROOT,
	})
		.stdout.toString()
		.split("\0")
		.filter((f) => /\.(ts|tsx|mts)$/.test(f) && !f.includes("node_modules/"))
	const files = Object.fromEntries(listed.map((f) => [f, readFileSync(join(ROOT, f), "utf8")]))
	expect(files[BRAND_MODULE]).toBeDefined()
	expect(castsOutsideBrand(files)).toEqual([])
})
