#!/usr/bin/env bun
/**
 * `bun scripts/ci-cd/forge-tests.ts [--list]`: runs, package by package, every test file that skips without the forge
 * build, so the one job that has the build runs each, and fails unless vitest's report shows each file run with every
 * test passed: vitest drops a file its config excludes without a word. The unit job has no build, and its skips would
 * pass silently. `--list` prints the files and runs nothing.
 *
 * A file needs the build when a `skipIf`/`runIf` condition in it names something that reaches
 * `contracts/bridge/evm/out`: a declaration, at any depth, whose text names that directory or another such name,
 * followed through imports and re-exports of relative and workspace modules. A package outside the repository cannot
 * name its build, so its names reach nothing. A `.skip(` call or a relative or workspace import it cannot resolve fails
 * the run, since it cannot say whether the build decides it.
 */
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import ts from "typescript"

const ROOT = join(import.meta.dir, "..", "..")
const WORKSPACES = ["apps", "packages"]
/** The forge build's directory, as a path or as `join` segments. */
const FORGE_OUT = /contracts\/bridge\/evm\/out|["']evm["'],\s*["']out["']/
const TEST_FILE = /\.test\.tsx?$/

function testFiles(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		if (name === "node_modules" || name.startsWith(".")) return []
		const path = join(dir, name)
		if (statSync(path).isDirectory()) return testFiles(path)
		return TEST_FILE.test(name) ? [path] : []
	})
}

/** The file a workspace package's import names, through its manifest's `exports` as Bun reads them. */
function resolveWorkspace(spec: string): string | undefined {
	const [, name, sub = ""] = /^@pp\/([\w-]+)(\/.+)?$/.exec(spec) ?? []
	const dir = WORKSPACES.map((top) => join(ROOT, top, name ?? "")).find((d) => name && existsSync(join(d, "package.json")))
	if (dir === undefined) return undefined
	const target = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).exports?.[`.${sub}`]
	const path = typeof target === "string" ? target : (target?.bun ?? target?.default)
	return typeof path === "string" ? join(dir, path) : undefined
}

/** The file a relative or workspace import names, if it is one. */
function resolveImport(from: string, spec: string): string | undefined {
	if (!spec.startsWith(".")) return resolveWorkspace(spec)
	const base = join(dirname(from), spec)
	return [base, base.replace(/\.js$/, ".ts"), `${base}.ts`, `${base}.tsx`, join(base, "index.ts")].find(
		(p) => existsSync(p) && statSync(p).isFile(),
	)
}

const parse = (file: string, text: string) => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)

function identifiers(node: ts.Node): string[] {
	const names: string[] = []
	const visit = (n: ts.Node) => {
		if (ts.isIdentifier(n)) names.push(n.text)
		ts.forEachChild(n, visit)
	}
	visit(node)
	return names
}

/** Whether `node` is called, or read a member of: `x.skip(…)`, `x.skip.each`. */
const heads = (node: ts.Expression): boolean =>
	(ts.isCallExpression(node.parent) || ts.isPropertyAccessExpression(node.parent)) && node.parent.expression === node

/** The conditions of every `.skipIf(c)` and `.runIf(c)`; it fails on any `.skip` (`.skip(`, `.skip.each`), whose reason it cannot read. */
function skipConditions(file: string, sf: ts.SourceFile): ts.Expression[] {
	const found: ts.Expression[] = []
	const visit = (node: ts.Node) => {
		if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
			const method = node.expression.name.text
			if ((method === "skipIf" || method === "runIf") && node.arguments[0] !== undefined) found.push(node.arguments[0])
		}
		// `.skip(`, `.skip.each(…)`, `.skip.concurrent(…)`; a data field named skip (`o.skip = []`) is not one.
		if (ts.isPropertyAccessExpression(node) && node.name.text === "skip" && heads(node))
			throw new Error(`forge-tests: ${file}: a \`.skip\` it cannot read; use skipIf or runIf`)
		ts.forEachChild(node, visit)
	}
	visit(sf)
	return found
}

/** A declaration's text, or an imported or re-exported name of another module (`*` for the whole module). */
type Binding = { text: string } | { from: string; module?: string; imported: string }
/** Each name a module binds; `*` holds the modules it re-exports whole. */
type Scope = Map<string, Binding[]>
type Named = [string, Binding][]

const scopes = new Map<string, Scope>()

function declaredNames(name: ts.BindingName): string[] {
	return ts.isIdentifier(name) ? [name.text] : name.elements.flatMap((e) => (ts.isOmittedExpression(e) ? [] : declaredNames(e.name)))
}

/** The names an import or a re-export binds, each to its name in the module it names (`*` for the whole module). */
function moduleBindings(file: string, node: ts.ImportDeclaration | ts.ExportDeclaration): Named {
	const spec = (node.moduleSpecifier as ts.StringLiteral).text
	const of = (imported: string, as: string): [string, Binding] => [as, { from: spec, module: resolveImport(file, spec), imported }]
	const clause = ts.isImportDeclaration(node) ? node.importClause : undefined
	const list = ts.isImportDeclaration(node) ? clause?.namedBindings : node.exportClause
	const own: Named = clause?.name ? [of("default", clause.name.text)] : []
	if (list === undefined) return ts.isExportDeclaration(node) ? [of("*", "*")] : own
	if (ts.isNamespaceImport(list) || ts.isNamespaceExport(list)) return [...own, of("*", list.name.text)]
	return [...own, ...list.elements.map((e) => of((e.propertyName ?? e.name).text, e.name.text))]
}

function declarationBindings(sf: ts.SourceFile, node: ts.Node): Named {
	if (ts.isVariableDeclaration(node)) return declaredNames(node.name).map((n) => [n, { text: node.getText(sf) }])
	if (ts.isExportAssignment(node)) return [["default", { text: node.getText(sf) }]]
	// `export { a as b }` of the module's own `a`: b is read as a.
	if (ts.isExportDeclaration(node) && node.exportClause !== undefined && ts.isNamedExports(node.exportClause))
		return node.exportClause.elements.map((e) => [e.name.text, { text: (e.propertyName ?? e.name).text }])
	if (!(ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node))) return []
	const text = { text: node.getText(sf) }
	const asDefault = node.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword) ? ["default"] : []
	return [...(node.name ? [node.name.text] : []), ...asDefault].map((n): [string, Binding] => [n, text])
}

/** Every name a module declares at any depth, imports or re-exports. */
function scopeOf(file: string, source?: string): Scope {
	const cached = scopes.get(file)
	if (cached !== undefined) return cached
	const sf = parse(file, source ?? readFileSync(file, "utf8"))
	const scope: Scope = new Map()
	const visit = (node: ts.Node) => {
		const fromModule = (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier !== undefined
		const named = fromModule ? moduleBindings(file, node) : declarationBindings(sf, node)
		for (const [name, b] of named) scope.set(name, [...(scope.get(name) ?? []), b])
		ts.forEachChild(node, visit)
	}
	visit(sf)
	scopes.set(file, scope)
	return scope
}

/** Whether `name`, as module `file` sees it, reaches the forge build. */
function reaches(file: string, name: string, seen: Set<string>): boolean {
	const key = `${file}\0${name}`
	if (seen.has(key)) return false
	seen.add(key)
	const scope = scopeOf(file)
	const bound = scope.get(name)
	if (bound === undefined) return (scope.get("*") ?? []).some((s) => "from" in s && importReaches(file, s, name, seen))
	return bound.some((b) => ("text" in b ? textReaches(file, b.text, name, seen) : importReaches(file, b, b.imported, seen)))
}

function textReaches(file: string, text: string, self: string, seen: Set<string>): boolean {
	return FORGE_OUT.test(text) || identifiers(parse("d.ts", text)).some((n) => n !== self && reaches(file, n, seen))
}

function importReaches(file: string, b: { from: string; module?: string }, imported: string, seen: Set<string>): boolean {
	if (b.module === undefined) {
		if (b.from.startsWith(".") || b.from.startsWith("@pp/"))
			throw new Error(`forge-tests: ${file}: cannot resolve ${b.from}, so cannot say whether it reaches the forge build`)
		return false
	}
	const module = b.module
	if (imported === "*")
		return FORGE_OUT.test(readFileSync(module, "utf8")) || [...scopeOf(module).keys()].some((n) => reaches(module, n, seen))
	return reaches(b.module, imported, seen)
}

/** Whether a test file skips some test when the forge build is absent. */
export function needsForgeBuild(file: string, source = readFileSync(file, "utf8")): boolean {
	if (!/\.(skipIf|runIf|skip)\b/.test(source)) return false
	scopes.delete(file)
	scopeOf(file, source)
	const seen = new Set<string>()
	return skipConditions(file, parse(file, source)).some(
		(c) => FORGE_OUT.test(c.getText()) || identifiers(c).some((n) => reaches(file, n, seen)),
	)
}

/** Each workspace with a test file that needs the forge build, and those files relative to it, in order. */
export function forgeTests(root = ROOT): { workspace: string; files: string[] }[] {
	return WORKSPACES.flatMap((top) => (existsSync(join(root, top)) ? readdirSync(join(root, top)).map((name) => `${top}/${name}`) : []))
		.filter((ws) => existsSync(join(root, ws, "package.json")))
		.sort()
		.map((workspace) => ({
			workspace,
			files: testFiles(join(root, workspace))
				.filter((f) => needsForgeBuild(f))
				.map((f) => relative(join(root, workspace), f))
				.sort(),
		}))
		.filter((w) => w.files.length > 0)
}

/** The command that runs `files` of `workspace`, through the workspace's own `test` script. */
export const testCommand = (workspace: string, files: readonly string[]): string[] => [
	"bun",
	"run",
	"--cwd",
	workspace,
	"test",
	"--",
	...files,
]

type Report = { testResults: { name: string; assertionResults: { title: string; status: string }[] }[] }

/** Each of `files` of `workspace` that the report shows not run, run with no test, or with a test that did not pass. */
export function unranFiles(report: Report, workspace: string, files: readonly string[]): string[] {
	return files.flatMap((file) => {
		const result = report.testResults.find((t) => t.name.endsWith(`/${workspace}/${file}`))
		if (result === undefined || result.assertionResults.length === 0) return [`${workspace}/${file}: not run`]
		const bad = result.assertionResults.filter((a) => a.status !== "passed")
		return bad.map((a) => `${workspace}/${file}: ${a.title.slice(0, 60)}: ${a.status}`)
	})
}

if (import.meta.main) {
	const list = process.argv[2] === "--list"
	const runs = forgeTests()
	if (runs.length === 0) {
		console.error("forge-tests: no test file skips without the forge build; the guard expects some")
		process.exit(1)
	}
	for (const { workspace, files } of runs) {
		console.log(`forge-tests: ${workspace}: ${files.join(" ")}`)
		if (list) continue
		const dir = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "forge-tests-"))
		const out = join(dir, "report.json")
		const [cmd = "bun", ...args] = testCommand(workspace, files)
		const reporters = ["--reporter=default", "--reporter=json", `--outputFile.json=${out}`]
		let [status, unran]: [number | null, string[]] = [null, []]
		try {
			status = spawnSync(cmd, [...args, ...reporters], { cwd: ROOT, stdio: "inherit" }).status
			if (status === 0) unran = unranFiles(JSON.parse(readFileSync(out, "utf8")) as Report, workspace, files)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
		if (status !== 0) process.exit(status ?? 1)
		if (unran.length > 0) {
			console.error(`forge-tests: ${unran.join("; ")}`)
			process.exit(1)
		}
	}
}
