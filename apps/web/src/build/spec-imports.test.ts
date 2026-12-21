import { spawnSync } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, resolve, sep } from "node:path"
import { expect, test } from "vitest"

const APP = resolve(import.meta.dirname, "../..")
const E2E = join(APP, "e2e")
const SRC = join(APP, "src") + sep

type ImportScanner = { scanImports(code: string): readonly { path: string }[] }
type BunRuntime = { Transpiler: new (o: { loader: "ts" }) => ImportScanner }
// The scanner the repository's import graph reads with (scripts/ci-cd/import-graph.ts). `bun --bun vitest` runs on
// Bun, whose types apps/web leaves out.
const scanner = new (globalThis as unknown as { Bun: BunRuntime }).Bun.Transpiler({ loader: "ts" })

/** The app modules `source`, the spec at `path`, loads at run time: each import, export and `import()` but a type-only one. */
function appImports(path: string, source: string): string[] {
	return scanner.scanImports(source).flatMap(({ path: spec }) => {
		const module = spec.startsWith(".") ? resolve(dirname(path), spec) : ""
		return module.startsWith(SRC) ? [module] : []
	})
}

/** Every app module the browser specs load: Playwright loads them itself, with none of Vite's defines. */
function specImports(): string[] {
	const found = new Set<string>()
	for (const file of readdirSync(E2E, { recursive: true, encoding: "utf8" })) {
		if (!file.endsWith(".ts")) continue
		const path = join(E2E, file)
		for (const module of appImports(path, readFileSync(path, "utf8"))) found.add(module)
	}
	return [...found].sort()
}

// Fails if the guard reads only named imports, so a spec's side-effect, re-exported or dynamic import of an app module
// goes unloaded, or if it loads a type-only one, which no run loads.
test("reads every runtime import a spec makes of an app module, and no type-only one", () => {
	const source = [
		'import "../src/a"',
		'import type { B } from "../src/b"',
		'export { c } from "../src/c"',
		'await import("../src/d")',
		'import { test } from "@pp/e2e-kit/fixtures/test.ts"',
	].join("\n")
	expect(appImports(join(E2E, "any.spec.ts"), source)).toEqual(["a", "c", "d"].map((m) => SRC + m))
})

// Fails if a module a browser spec imports reads a Vite define such as `__PP_TARGET__` when it loads, which stops
// every spec of the run before the first one starts.
test("every app module a browser spec imports loads outside the Vite build", () => {
	const modules = specImports()
	expect(modules.length).toBeGreaterThan(0)
	const run = spawnSync("bun", ["-e", `for (const m of ${JSON.stringify(modules)}) await import(m)`], {
		cwd: APP,
		encoding: "utf8",
	})
	expect({ status: run.status, stderr: run.status === 0 ? "" : run.stderr }).toEqual({ status: 0, stderr: "" })
}, 60_000)
