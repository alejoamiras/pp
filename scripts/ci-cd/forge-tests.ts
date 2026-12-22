#!/usr/bin/env bun
/**
 * `bun scripts/ci-cd/forge-tests.ts [--list]`: runs, package by package, every test file that skips without the forge
 * build, so the one job that has the build runs each. The unit job has no build, and its skips would pass silently.
 * `--list` prints the files and runs nothing.
 *
 * A file needs the build when a `skipIf`/`runIf` condition of one of its `it`, `test` or `describe` calls names
 * something that reaches `contracts/bridge/evm/out`: a declaration of the file whose text names that directory or
 * another such name, or an import from a relative or workspace module whose text names it. A condition that reaches
 * a name from any other package but vitest or a runtime's own fails the run, since its module is not read.
 */
import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import ts from "typescript"

const ROOT = join(import.meta.dir, "..", "..")
const WORKSPACES = ["apps", "packages"]
/** Modules whose names no skip condition can reach the forge build through. */
const OPAQUE_SAFE = /^(vitest|node:.+|bun:.+)$/
/** The forge build's directory, as a path or as `join` segments. */
const FORGE_OUT = /contracts\/bridge\/evm\/out|["']evm["'],\s*["']out["']/
const GATED_CALLS = new Set(["it", "test", "describe"])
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
	return [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")].find((p) => existsSync(p) && statSync(p).isFile())
}

/** The conditions of `it.skipIf(c)`, `test.runIf(c)`, `describe.skipIf(c)` and the like. */
function skipConditions(sf: ts.SourceFile): ts.Expression[] {
	const found: ts.Expression[] = []
	const visit = (node: ts.Node) => {
		if (
			ts.isCallExpression(node) &&
			ts.isPropertyAccessExpression(node.expression) &&
			["skipIf", "runIf"].includes(node.expression.name.text) &&
			ts.isIdentifier(node.expression.expression) &&
			GATED_CALLS.has(node.expression.expression.text) &&
			node.arguments[0] !== undefined
		)
			found.push(node.arguments[0])
		ts.forEachChild(node, visit)
	}
	visit(sf)
	return found
}

function identifiers(node: ts.Node): string[] {
	const names: string[] = []
	const visit = (n: ts.Node) => {
		if (ts.isIdentifier(n)) names.push(n.text)
		ts.forEachChild(n, visit)
	}
	visit(node)
	return names
}

function importedNames(clause: ts.ImportClause | undefined): string[] {
	const named = clause?.namedBindings
	if (named === undefined) return clause?.name ? [clause.name.text] : []
	const rest = ts.isNamedImports(named) ? named.elements.map((e) => e.name.text) : [named.name.text]
	return clause?.name ? [clause.name.text, ...rest] : rest
}

/** A declaration's text, or an import's specifier and the file it resolves to when relative. */
type Binding = { text: string; from?: string; module?: string }

function statementBindings(file: string, sf: ts.SourceFile, stmt: ts.Statement): [string, Binding][] {
	if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
		const from = stmt.moduleSpecifier.text
		const module = resolveImport(file, from)
		return importedNames(stmt.importClause).map((name) => [name, { text: "", from, module }])
	}
	if (ts.isVariableStatement(stmt))
		return stmt.declarationList.declarations.flatMap((d): [string, Binding][] =>
			ts.isIdentifier(d.name) ? [[d.name.text, { text: d.getText(sf) }]] : [],
		)
	if (ts.isFunctionDeclaration(stmt) && stmt.name) return [[stmt.name.text, { text: stmt.getText(sf) }]]
	return []
}

/** Each name the file declares or imports, with the text that says whether it reaches the forge build. */
function bindings(file: string, sf: ts.SourceFile): Map<string, Binding> {
	return new Map(sf.statements.flatMap((stmt) => statementBindings(file, sf, stmt)))
}

/** Whether a test file skips some test when the forge build is absent. */
export function needsForgeBuild(file: string, source = readFileSync(file, "utf8")): boolean {
	if (!/\.(skipIf|runIf)\(/.test(source)) return false
	const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
	const bound = bindings(file, sf)
	const seen = new Set<string>()
	const reaches = (name: string): boolean => {
		if (seen.has(name)) return false
		seen.add(name)
		const b = bound.get(name)
		if (b === undefined) return false
		if (b.module !== undefined) return FORGE_OUT.test(readFileSync(b.module, "utf8"))
		if (b.from !== undefined) {
			if (OPAQUE_SAFE.test(b.from)) return false
			throw new Error(`forge-tests: ${file}: a skip condition reaches ${name} from ${b.from}, whose module it does not read`)
		}
		if (FORGE_OUT.test(b.text)) return true
		const inner = ts.createSourceFile("d.ts", b.text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
		return identifiers(inner).some((n) => n !== name && reaches(n))
	}
	return skipConditions(sf).some((c) => FORGE_OUT.test(c.getText(sf)) || identifiers(c).some(reaches))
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
		const [cmd = "bun", ...args] = testCommand(workspace, files)
		const run = spawnSync(cmd, args, { cwd: ROOT, stdio: "inherit" })
		if (run.status !== 0) process.exit(run.status ?? 1)
	}
}
