import { spawnSync } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, resolve, sep } from "node:path"
import { expect, test } from "vitest"

const APP = resolve(import.meta.dirname, "../..")
const E2E = join(APP, "e2e")
const SRC = join(APP, "src") + sep

/** The app modules the browser specs import at run time: Playwright loads them itself, with none of Vite's defines. */
function specImports(): string[] {
	const found = new Set<string>()
	for (const file of readdirSync(E2E, { recursive: true, encoding: "utf8" })) {
		if (!file.endsWith(".ts")) continue
		const path = join(E2E, file)
		for (const [, typeOnly, spec] of readFileSync(path, "utf8").matchAll(/^import(\s+type)?\b[\s\S]*?\bfrom\s+"([^"]+)"/gm)) {
			const module = spec?.startsWith(".") ? resolve(dirname(path), spec) : undefined
			if (typeOnly === undefined && module?.startsWith(SRC)) found.add(module)
		}
	}
	return [...found].sort()
}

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
