/**
 * Every case in bridge-core's stack suite is required by name in a group a workflow checks, so a new case cannot
 * skip, or be filtered away, with nobody noticing: check-cases fails a group's absent or skipped case, but only one
 * the group lists.
 */
import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import ts from "typescript"
import { CASE_GROUPS, type CaseGroup } from "../../packages/bridge-core/scripts/check-cases"

const ROOT = join(import.meta.dir, "..", "..")
const STACK = "packages/bridge-core/test/integration/stack"
const WORKFLOWS = ".github/workflows"
/** A case's id: capitals, digits, then at most one lower-case letter (D1a, S6u, TP1, OL2). */
const CASE_ID = /^[A-Z]+\d+[a-z]?(?= )/
const TEST_CALLS = new Set(["it", "test"])

/** The callee's root name: `it` for `it(…)`, `it.skipIf(…)(…)`, `it.only(…)` and `it.each(…)(…)`. */
function rootName(callee: ts.Expression): string | undefined {
	if (ts.isIdentifier(callee)) return callee.text
	if (ts.isPropertyAccessExpression(callee)) return rootName(callee.expression)
	if (ts.isCallExpression(callee)) return rootName(callee.expression)
	return undefined
}

/** The title of each `it`/`test` call in a file; a title that is not one literal string is refused by its line. */
export function testTitles(file: string, source: string): { titles: string[]; unread: string[] } {
	const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
	const titles: string[] = []
	const unread: string[] = []
	const visit = (node: ts.Node) => {
		// A call whose callee is itself a call (`it.skipIf(c)(title, …)`) is the test; the inner call carries no title.
		if (
			ts.isCallExpression(node) &&
			TEST_CALLS.has(rootName(node.expression) ?? "") &&
			!(ts.isCallExpression(node.parent) && node.parent.expression === node)
		) {
			const [title] = node.arguments
			if (title !== undefined && (ts.isStringLiteral(title) || ts.isNoSubstitutionTemplateLiteral(title))) titles.push(title.text)
			else unread.push(`${file}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1}`)
		}
		ts.forEachChild(node, visit)
	}
	visit(sf)
	return { titles, unread }
}

/** The groups some workflow runs check-cases on. */
function checkedGroups(): CaseGroup[] {
	const groups = new Set<string>()
	for (const f of readdirSync(join(ROOT, WORKFLOWS)))
		for (const m of readFileSync(join(ROOT, WORKFLOWS, f), "utf8").matchAll(/check-cases\.ts\s+([a-z][a-z-]*)/g))
			groups.add(m[1] as string)
	return [...groups].filter((g): g is CaseGroup => g in CASE_GROUPS)
}

describe("the stack suite's cases", () => {
	test("each case in a stack test file is required by a group a workflow checks", () => {
		const required = checkedGroups().flatMap((g) => CASE_GROUPS[g])
		expect(required.length, "a workflow checks some group").toBeGreaterThan(0)
		const files = readdirSync(join(ROOT, STACK)).filter((f) => f.endsWith(".stack.test.ts"))
		expect(files.length).toBeGreaterThan(0)
		const unread: string[] = []
		const unlisted: string[] = []
		for (const f of files) {
			const parsed = testTitles(f, readFileSync(join(ROOT, STACK, f), "utf8"))
			unread.push(...parsed.unread)
			for (const t of parsed.titles)
				if (CASE_ID.test(t) && !required.some((id) => t.startsWith(`${id} `))) unlisted.push(`${f}: ${t.slice(0, 60)}`)
		}
		expect(unread, "a test title this check cannot read: make it one literal string").toEqual([])
		expect(unlisted, "add each to a group in packages/bridge-core/scripts/check-cases.ts").toEqual([])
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
		].join("\n")
		expect(testTitles("x.ts", src)).toEqual({ titles: ["A1 plain", "A2 skipped when x", "A3 template", "A4 each"], unread: ["x.ts:5"] })
		expect(CASE_ID.test("TP1 claims: two notes")).toBe(true)
		expect(CASE_ID.test("a helper with no id")).toBe(false)
	})
})
