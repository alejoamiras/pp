/**
 * Every case in bridge-core's stack suite is required by name in a group a workflow checks, so a new case cannot
 * skip, or be filtered away, with nobody noticing: check-cases fails a group's absent or skipped case, but only one
 * the group lists. It reads every module under stack/, its helpers included, but the recovery suite's files, which
 * the nightly holds to a count of their cases.
 */
import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import ts from "typescript"
import { CASE_GROUPS, type CaseGroup, EXPERIMENTAL_FILES } from "../../packages/bridge-core/scripts/check-cases"

const ROOT = join(import.meta.dir, "..", "..")
const STACK = "test/integration/stack"
const WORKFLOWS = ".github/workflows"
/** A case's id: capitals, digits, then at most one lower-case letter (D1a, S6u, TP1, OL2). */
const CASE_ID = /^[A-Z]+\d+[a-z]?(?= )/
const TEST_CALLS = new Set(["it", "test"])

/** The callee's root name: `it` for `it(…)`, `it.skipIf(…)(…)`, `it.only(…)`, `it.each(…)(…)` and `it.each\`…\`(…)`. */
function rootName(callee: ts.Expression): string | undefined {
	if (ts.isIdentifier(callee)) return callee.text
	if (ts.isPropertyAccessExpression(callee)) return rootName(callee.expression)
	if (ts.isCallExpression(callee)) return rootName(callee.expression)
	if (ts.isTaggedTemplateExpression(callee)) return rootName(callee.tag)
	return undefined
}

/** An import of `it` or `test` under another name, or of vitest whole under a namespace. */
const importsAnotherName = (node: ts.Node): boolean =>
	(ts.isImportSpecifier(node) && node.propertyName !== undefined && TEST_CALLS.has(node.propertyName.text)) ||
	(ts.isNamespaceImport(node) && (node.parent.parent.moduleSpecifier as ts.StringLiteral).text === "vitest")

/**
 * The title of each `it`/`test` call in a file. A title that is not one literal string, and another name for `it` or
 * `test` (an alias, an import under another name, `test.extend`), is refused by its line.
 */
export function testTitles(file: string, source: string): { titles: string[]; unread: string[] } {
	const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
	const titles: string[] = []
	const unread = new Set<string>()
	const line = (node: ts.Node) => `${file}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1}`
	// A `test` an enclosing scope declares (a viem test client, say) is not vitest's, so its calls are not tests there.
	const declares = (s: ts.Node, name: string) =>
		ts.isVariableStatement(s) && s.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === name)
	const shadowed = (at: ts.Node, name: string): boolean => {
		for (let n: ts.Node | undefined = at.parent; n !== undefined; n = n.parent) {
			if ((ts.isBlock(n) || ts.isSourceFile(n)) && n.statements.some((s) => declares(s, name))) return true
			if (ts.isFunctionLike(n) && n.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === name)) return true
		}
		return false
	}
	const calls = (callee: ts.Expression) => {
		const root = rootName(callee) ?? ""
		return TEST_CALLS.has(root) && !shadowed(callee, root)
	}
	const visit = (node: ts.Node) => {
		const renamed =
			(ts.isVariableDeclaration(node) && node.initializer !== undefined && calls(node.initializer)) || importsAnotherName(node)
		if (renamed) unread.add(line(node))
		// A call whose callee is itself a call (`it.skipIf(c)(title, …)`) is the test; the inner call carries no title.
		if (ts.isCallExpression(node) && calls(node.expression) && !(ts.isCallExpression(node.parent) && node.parent.expression === node)) {
			const [title] = node.arguments
			if (title !== undefined && (ts.isStringLiteral(title) || ts.isNoSubstitutionTemplateLiteral(title))) titles.push(title.text)
			else unread.add(line(node))
		}
		ts.forEachChild(node, visit)
	}
	visit(sf)
	return { titles, unread: [...unread] }
}

/** The groups some workflow step runs check-cases on, read from each step's `run`, its comment lines aside. */
function checkedGroups(): CaseGroup[] {
	const groups = new Set<string>()
	for (const f of readdirSync(join(ROOT, WORKFLOWS)))
		for (const job of Object.values(Bun.YAML.parse(readFileSync(join(ROOT, WORKFLOWS, f), "utf8")).jobs ?? {}) as {
			steps?: { run?: string }[]
		}[])
			for (const step of job.steps ?? [])
				for (const m of (step.run ?? "").replace(/^\s*#.*$/gm, "").matchAll(/check-cases\.ts\s+([a-z][a-z-]*)/g))
					groups.add(m[1] as string)
	return [...groups].filter((g): g is CaseGroup => g in CASE_GROUPS)
}

/** The globs a bridge-core vitest config's `key` lists, each a string literal; relative to the package. */
function configList(config: string, key: "include" | "exclude"): string[] {
	const text = readFileSync(join(ROOT, "packages/bridge-core", config), "utf8")
	const list = new RegExp(`\\b${key}:\\s*\\[([^\\]]*)\\]`).exec(text)?.[1] ?? ""
	const globs = [...list.matchAll(/"([^"]+)"/g)].map((m) => m[1] as string)
	if (globs.length === 0 || list.replace(/"[^"]*"|[\s,]/g, "") !== "") throw new Error(`${config}: ${key} is not a list of strings`)
	return globs
}

/** The files a bridge-core vitest config's `include` takes. */
const configIncludes = (config: string): string[] => configList(config, "include")

/** Every module under stack/, as a path relative to bridge-core. */
const modulesUnder = (dir: string): string[] =>
	readdirSync(join(ROOT, "packages/bridge-core", dir)).flatMap((name) => {
		const path = `${dir}/${name}`
		if (statSync(join(ROOT, "packages/bridge-core", path)).isDirectory()) return modulesUnder(path)
		return name.endsWith(".ts") ? [path] : []
	})

describe("the stack suite's cases", () => {
	test("each case in a stack test file is required by a group a workflow checks", () => {
		const required = checkedGroups().flatMap((g) => CASE_GROUPS[g])
		expect(required.length, "a workflow checks some group").toBeGreaterThan(0)
		const recovery = configIncludes("vitest.recovery.config.ts")
		const stack = configIncludes("vitest.stack.config.ts")
		expect(
			stack.filter((g) => !g.startsWith(`${STACK}/`)),
			"the stack config collects only under stack/",
		).toEqual([])
		const takes = (globs: string[], f: string) => globs.some((g) => new Bun.Glob(g).match(f))
		const files = modulesUnder(STACK).filter((f) => !takes(recovery, f))
		expect(files.filter((f) => takes(stack, f)).length, "the stack config collects some of them").toBeGreaterThan(0)
		const unread: string[] = []
		const unlisted: string[] = []
		for (const f of files) {
			const parsed = testTitles(f, readFileSync(join(ROOT, "packages/bridge-core", f), "utf8"))
			unread.push(...parsed.unread)
			for (const t of parsed.titles)
				if (CASE_ID.test(t) && !required.some((id) => t.startsWith(`${id} `))) unlisted.push(`${f}: ${t.slice(0, 60)}`)
		}
		expect(unread, "a test title this check cannot read: make it one literal string").toEqual([])
		expect(unlisted, "add each to a group in packages/bridge-core/scripts/check-cases.ts").toEqual([])
	})

	// The bridge shards' stack carries no policy signer: the suite leaves these files out, so their cases are their own
	// jobs' alone, never a skip in a shard's report.
	test("the stack suite leaves out exactly the experimental files, which their own config takes, and whose every case is their job's", () => {
		const files = EXPERIMENTAL_FILES.map((f) => f.file)
		expect(configList("vitest.stack.config.ts", "exclude")).toEqual(["**/node_modules/**", ...files])
		expect(configIncludes("vitest.experimental.config.ts")).toEqual(files)
		expect(configList("vitest.experimental.config.ts", "exclude")).toEqual(["**/node_modules/**"])
		const has = (group: CaseGroup, t: string) => CASE_GROUPS[group].some((id) => t.startsWith(`${id} `))
		for (const { group, file } of EXPERIMENTAL_FILES) {
			const { titles } = testTitles(file, readFileSync(join(ROOT, "packages/bridge-core", file), "utf8"))
			expect(titles.length, file).toBeGreaterThan(0)
			expect(
				titles.filter((t) => !has(group, t)),
				`${file}: a case ${group} does not require`,
			).toEqual([])
			expect(
				titles.filter((t) => has("bridge", t)),
				`${file}: a case the shards require`,
			).toEqual([])
		}
	})

	test("titles are read through every test call form, and a computed one is refused", () => {
		const src = [
			'it("A1 plain", () => {})',
			'it.skipIf(x)("A2 skipped when x", () => {})',
			"test(`A3 template`, () => {})",
			'it.each([1])("A4 each", () => {})',
			// A template with a substitution, spelled so no lint reads it as one.
			"it(`A5 $" + "{n}`, () => {})",
			'describe("D1 not a test", () => {})',
			'it.each`a\n${"$"}{1}`("A6 tagged each", () => {})',
			"const t = test.extend({})",
			'import { it as check } from "vitest"',
		].join("\n")
		expect(testTitles("x.ts", src)).toEqual({
			titles: ["A1 plain", "A2 skipped when x", "A3 template", "A4 each", "A6 tagged each"],
			unread: ["x.ts:5", "x.ts:9", "x.ts:10"],
		})
		// A file's own `test`, such as a viem test client, makes no test.
		expect(testTitles("y.ts", "const test = createTestClient({})\ntest.mine({ blocks: 1 })")).toEqual({ titles: [], unread: [] })
		const scoped = 'function f() {\n\tconst test = client()\n\ttest.mine(1)\n}\ntest("Z9 still a test", () => {})'
		expect(testTitles("z.ts", scoped)).toEqual({ titles: ["Z9 still a test"], unread: [] })
		expect(testTitles("v.ts", 'import * as v from "vitest"\nv.it("Z7 through a namespace", () => {})').unread).toEqual(["v.ts:1"])
		expect(CASE_ID.test("TP1 claims: two notes")).toBe(true)
		expect(CASE_ID.test("a helper with no id")).toBe(false)
	})
})
