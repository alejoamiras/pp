import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join, posix } from "node:path"
import ts from "typescript"

/**
 * viem answers an `OffchainLookup` revert (EIP-3668) by fetching the URLs inside it unless the client was
 * built with `ccipRead: false`, so an endpoint or contract a client reads could send this process to a URL
 * of its choosing. Every client built outside tests turns it off in the object literal it is built from.
 * `createTestClient` cannot: its config type has no `ccipRead`. Its actions never eth_call, so each file
 * outside tests that builds one is listed in TEST_CLIENTS, and a new one fails here until someone checks
 * what it is extended with. viem's other client factories are refused outside tests.
 *
 * Outside tests means every source file but test files, plus every test file that a package `exports`
 * entry reaches, directly or through relative imports: commands outside tests run those. Untracked files
 * that git does not ignore count, and a file that cannot be read or parsed fails the guard.
 */
const ROOT = join(import.meta.dir, "..", "..")
const SELF = "scripts/ci-cd/ccip-read.test.ts"
const SOURCE = /\.[cm]?[jt]sx?$/
const TEST = /\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test\/|^apps\/web\/e2e\//
const VIEM = /^viem(?:\/|$)/
/** Test clients outside tests, each used only for anvil's own methods (setBalance, increaseTime, mine). */
const TEST_CLIENTS = ["packages/bridge-core/scripts/stack-actors.ts", "packages/pool-client/test/support/seed.ts"]

type Kind = "checked" | "test" | "unchecked"
// `createClient` is a common name, so it counts only when it comes from viem; the others count wherever
// they came from.
const COMMON = "createClient"
const KINDS = new Map<string, Kind>([
	["createPublicClient", "checked"],
	["createWalletClient", "checked"],
	[COMMON, "checked"],
	["createTestClient", "test"],
	["createBundlerClient", "unchecked"],
	["createPaymasterClient", "unchecked"],
	["createClientResolver", "unchecked"],
])
type Scope = { names: Map<string, Kind>; modules: Set<string> }
type Ccip = "unset" | "off" | "other" | "overridable"
const WHY: Record<Exclude<Ccip, "off">, string> = {
	unset: "it does not set ccipRead: false",
	other: "its last ccipRead is not the literal false",
	overridable: "a spread or computed key after ccipRead: false can turn it back on",
}
const DYNAMIC = Symbol("computed key")
const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]

const kindOf = (file: string) => (file.endsWith("x") ? ts.ScriptKind.TSX : /\.[cm]?js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS)

const textOf = (n: ts.Node | undefined): string | undefined =>
	n !== undefined && (ts.isIdentifier(n) || ts.isStringLiteralLike(n) || ts.isPrivateIdentifier(n)) ? n.text : undefined

const kindOfName = (name: string | undefined, fromViem: boolean): Kind | undefined =>
	name === undefined || (name === COMMON && !fromViem) ? undefined : KINDS.get(name)

/** The key a config property sets; DYNAMIC when it is computed from anything but a literal. */
function keyOf(p: ts.ObjectLiteralElementLike): string | typeof DYNAMIC | undefined {
	if (p.name === undefined) return undefined
	if (!ts.isComputedPropertyName(p.name)) return textOf(p.name)
	const e = p.name.expression
	return ts.isStringLiteralLike(e) || ts.isNumericLiteral(e) ? e.text : DYNAMIC
}

function nextCcip(state: Ccip, p: ts.ObjectLiteralElementLike): Ccip {
	const key = keyOf(p)
	if (ts.isSpreadAssignment(p) || key === DYNAMIC) return state === "off" ? "overridable" : state
	if (key !== "ccipRead") return state
	return ts.isPropertyAssignment(p) && p.initializer.kind === ts.SyntaxKind.FalseKeyword ? "off" : "other"
}

/** Why a factory call's config does not turn CCIP-read off, or undefined when it does. */
function configProblem(call: ts.CallExpression): string | undefined {
	const config = call.arguments[0]
	if (config === undefined || !ts.isObjectLiteralExpression(config)) return "its config is not an object literal"
	const state = config.properties.reduce(nextCcip, "unset")
	return state === "off" ? undefined : WHY[state]
}

/** The specifier of `import("…")` or `require("…")`, awaited or parenthesized. */
function loadedModule(e: ts.Expression): string | undefined {
	let x = e
	while (ts.isParenthesizedExpression(x) || ts.isAwaitExpression(x)) x = x.expression
	if (!ts.isCallExpression(x)) return undefined
	const loader = x.expression.kind === ts.SyntaxKind.ImportKeyword || textOf(x.expression) === "require"
	return loader ? textOf(x.arguments[0]) : undefined
}

const isViemLoad = (e: ts.Expression) => VIEM.test(loadedModule(e) ?? "")

function addImport(scope: Scope, s: ts.ImportDeclaration): void {
	const bound = s.importClause?.namedBindings
	const fromViem = VIEM.test(textOf(s.moduleSpecifier) ?? "")
	if (bound !== undefined && ts.isNamespaceImport(bound)) {
		if (fromViem) scope.modules.add(bound.name.text)
		return
	}
	for (const el of bound?.elements ?? []) {
		const kind = kindOfName(textOf(el.propertyName ?? el.name), fromViem)
		if (kind !== undefined) scope.names.set(el.name.text, kind)
	}
}

/** The names bound to a factory, and the names bound to a viem module object, anywhere in the file. */
function scopeOf(sf: ts.SourceFile): Scope {
	const scope: Scope = { names: new Map([...KINDS].filter(([name]) => name !== COMMON)), modules: new Set() }
	const visit = (n: ts.Node): void => {
		if (ts.isImportDeclaration(n)) addImport(scope, n)
		else if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference)) {
			if (VIEM.test(textOf(n.moduleReference.expression) ?? "")) scope.modules.add(n.name.text)
		} else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && isViemLoad(n.initializer))
			scope.modules.add(n.name.text)
		ts.forEachChild(n, visit)
	}
	visit(sf)
	return scope
}

/** An identifier that names a member or a declared property rather than referring to a binding. */
function nameSlot(id: ts.Identifier): boolean {
	const p = id.parent
	if (ts.isPropertyAccessExpression(p)) return p.name === id
	const named =
		ts.isPropertyAssignment(p) ||
		ts.isPropertyDeclaration(p) ||
		ts.isPropertySignature(p) ||
		ts.isMethodDeclaration(p) ||
		ts.isMethodSignature(p) ||
		ts.isGetAccessor(p) ||
		ts.isSetAccessor(p) ||
		ts.isEnumMember(p)
	return named && p.name === id
}

const isModule = (e: ts.Expression | undefined, scope: Scope) =>
	e !== undefined && ((ts.isIdentifier(e) && scope.modules.has(e.text)) || isViemLoad(e))

/** Which factory `n` refers to, if any. */
function factoryKind(n: ts.Node, scope: Scope): Kind | undefined {
	if (ts.isIdentifier(n)) return nameSlot(n) ? undefined : scope.names.get(n.text)
	if (ts.isPropertyAccessExpression(n)) return kindOfName(n.name.text, isModule(n.expression, scope))
	if (ts.isElementAccessExpression(n)) return kindOfName(textOf(n.argumentExpression), isModule(n.expression, scope))
	if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent)) {
		const decl = n.parent.parent
		return kindOfName(textOf(n.propertyName ?? n.name), isModule(ts.isVariableDeclaration(decl) ? decl.initializer : undefined, scope))
	}
	return undefined
}

function callProblem(call: ts.CallExpression, kind: Kind, testClients: boolean): string | undefined {
	if (kind === "checked") return configProblem(call)
	if (kind === "unchecked")
		return "a viem client factory this guard does not check; build the client with createPublicClient or createWalletClient"
	return testClients ? undefined : "a test client outside tests; list the file in TEST_CLIENTS once nothing extends it with eth_call"
}

/** Why a node that is not a factory call still reaches a factory, or undefined when it does not. */
function referenceProblem(n: ts.Node, scope: Scope): string | undefined {
	if (factoryKind(n, scope) !== undefined) return "a factory used without being called; what it builds cannot be checked"
	const from = ts.isExportSpecifier(n) ? n.parent.parent.moduleSpecifier : ts.isExportDeclaration(n) ? n.moduleSpecifier : undefined
	if (!VIEM.test(textOf(from) ?? "")) return undefined
	if (ts.isExportSpecifier(n) && kindOfName(textOf(n.propertyName ?? n.name), true))
		return "a factory re-exported; its callers are not checked"
	if (ts.isExportDeclaration(n) && (n.exportClause === undefined || ts.isNamespaceExport(n.exportClause)))
		return "viem's factories re-exported; their callers are not checked"
	return undefined
}

/** Imports only bind names, and types cannot build a client; an instantiation expression can. */
const skipped = (n: ts.Node) => ts.isImportDeclaration(n) || (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n))

function parse(file: string, text: string): ts.SourceFile {
	return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kindOf(file))
}

/** The first syntax error in `sf`, if any. The parser recovers from them, so its tree may hide a call. */
function syntaxError(sf: ts.SourceFile): string | undefined {
	const d = (sf as unknown as { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics
	if (!Array.isArray(d)) return "the TypeScript parser no longer reports syntax errors where this guard reads them"
	return d.length === 0 ? undefined : ts.flattenDiagnosticMessageText(d[0].messageText, " ")
}

/** Every problem in a parsed file; see ccipProblems. */
function problemsIn(sf: ts.SourceFile, testClients: boolean): string[] {
	const syntax = syntaxError(sf)
	if (syntax !== undefined) return [`${sf.fileName}: cannot be parsed: ${syntax}`]
	const scope = scopeOf(sf)
	const problems: string[] = []
	const report = (node: ts.Node, why: string) => {
		const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
		problems.push(`${sf.fileName}:${line + 1}: ${node.getText(sf).split("\n")[0]}: ${why}`)
	}
	const visit = (node: ts.Node): void => {
		if (skipped(node)) return
		const kind = ts.isCallExpression(node) ? factoryKind(node.expression, scope) : undefined
		if (kind !== undefined && ts.isCallExpression(node)) {
			const why = callProblem(node, kind, testClients)
			if (why !== undefined) report(node, why)
			node.arguments.forEach(visit)
			return
		}
		const why = referenceProblem(node, scope)
		if (why === undefined) ts.forEachChild(node, visit)
		else report(node, why)
	}
	visit(sf)
	return problems
}

/**
 * Every factory call in `text` whose config leaves CCIP-read on, every use of a factory that is not a call
 * (passed, stored, destructured or re-exported), since what such a use builds cannot be checked here, every
 * test client unless `testClients` allows them, every other viem factory, and a syntax error.
 */
export function ccipProblems(file: string, text: string, testClients = false): string[] {
	return problemsIn(parse(file, text), testClients)
}

/** The relative specifiers `sf` imports, re-exports or loads. */
function relativeImports(sf: ts.SourceFile): string[] {
	const found: string[] = []
	const visit = (n: ts.Node): void => {
		const spec =
			ts.isImportDeclaration(n) || ts.isExportDeclaration(n)
				? textOf(n.moduleSpecifier)
				: ts.isCallExpression(n)
					? loadedModule(n)
					: undefined
		if (spec?.startsWith(".")) found.push(spec)
		ts.forEachChild(n, visit)
	}
	visit(sf)
	return found
}

/** The listed file a relative specifier from `from` names, or undefined. */
export function resolveRelative(from: string, spec: string, listed: ReadonlySet<string>): string | undefined {
	const base = posix.normalize(posix.join(posix.dirname(from), spec))
	const typed = base.replace(/\.([cm]?)js(x?)$/, ".$1ts$2")
	const candidates = [base, typed, ...EXTENSIONS.map((e) => base + e), ...EXTENSIONS.map((e) => `${base}/index${e}`)]
	return candidates.find((c) => listed.has(c))
}

/** Every string an `exports` map leads to, through any nesting of conditions and subpaths. */
function exportTargets(exports: unknown): string[] {
	if (typeof exports === "string") return [exports]
	if (exports === null || typeof exports !== "object") return []
	return Object.values(exports).flatMap(exportTargets)
}

/** The test files a package `exports` entry reaches, directly or through relative imports. */
export function reachedTestFiles(
	listed: ReadonlySet<string>,
	read: (file: string) => string,
	load: (file: string) => ts.SourceFile | undefined,
) {
	const queue = [...listed]
		.filter((f) => f.endsWith("package.json"))
		.flatMap((pkg) => exportTargets(JSON.parse(read(pkg)).exports).map((t) => posix.normalize(posix.join(posix.dirname(pkg), t))))
		.filter((f) => TEST.test(f) && SOURCE.test(f) && listed.has(f))
	const reached = new Set<string>()
	const unresolved: string[] = []
	for (let f = queue.pop(); f !== undefined; f = queue.pop()) {
		if (reached.has(f)) continue
		reached.add(f)
		for (const spec of relativeImports(load(f) ?? parse(f, ""))) {
			const target = resolveRelative(f, spec, listed)
			if (target === undefined && (posix.extname(spec) === "" || SOURCE.test(spec))) unresolved.push(`${f}: cannot resolve ${spec}`)
			else if (target !== undefined && TEST.test(target)) queue.push(target)
		}
	}
	return { reached, unresolved }
}

test("the matcher passes CCIP-read turned off and catches every other spelling it recognises", () => {
	const imports = 'import { createPublicClient, createWalletClient, createClient, http } from "viem"\n'
	const cases: [string, number][] = [
		["createPublicClient({ transport: http(), ccipRead: false })", 0],
		["createPublicClient({ ...base, ccipRead: false })", 0],
		["createPublicClient<typeof chain>({ ccipRead: false, transport })", 0],
		["createWalletClient({\n\taccount,\n\tccipRead: false,\n\ttransport: http(url),\n})", 0],
		['createPublicClient({ "ccipRead": false })', 0],
		['createPublicClient({ ["ccipRead"]: false })', 0],
		["type C = ReturnType<typeof createPublicClient>", 0],
		['const s = "createPublicClient({})" // createPublicClient({})', 0],
		["const o = { createPublicClient: 1 }; o.createClient()", 0],
		["createPublicClient({ transport: http() })", 1],
		["createClient({ transport })", 1],
		["createWalletClient({ ccipRead: false, ...opts })", 1],
		["createPublicClient({ ccipRead: false, [key]: true })", 1],
		['createPublicClient({ ccipRead: false, ["ccipRead"]: true })', 1],
		["createPublicClient({ [ccipRead]: false })", 1],
		["createPublicClient({ get ccipRead() { return false } })", 1],
		["createPublicClient(opts)", 1],
		["createPublicClient()", 1],
		["createPublicClient({ ccipRead })", 1],
		["createPublicClient({ ccipRead: true })", 1],
		["createPublicClient({ ccipRead: undefined })", 1],
		["createPublicClient({ ccipRead: false, ccipRead: {} })", 1],
		["const make = createPublicClient", 1],
		["const make = createPublicClient<typeof chain>", 1],
		["wrap(createWalletClient)", 1],
		["const m = { createPublicClient }", 1],
		["(createPublicClient)({ ccipRead: false })", 1],
		["createPublicClient.call(null, { ccipRead: false })", 1],
		["f(createPublicClient({ transport }))", 1],
		["const c = createPublicClient({ transport }).extend(walletActions)", 1],
		["createPublicClient({ ccipRead: false, transport }", 1],
	]
	const spelled: [string, number][] = [
		['import { createPublicClient as make } from "viem"\nmake({ transport })', 1],
		['import { createPublicClient as make } from "viem"\nmake({ ccipRead: false })', 0],
		['import { createClient } from "redis"\ncreateClient()', 0],
		['import * as viem from "viem"\nviem.createPublicClient({ transport })', 1],
		['import * as viem from "viem"\nviem.createClient({ transport })', 1],
		['import * as viem from "viem"\nviem.createWalletClient({ ccipRead: false })', 0],
		['import viem = require("viem")\nviem.createClient({ transport })', 1],
		['const viem = await import("viem")\nviem.createClient({ transport })', 1],
		['(await import("viem")).createClient({ transport })', 1],
		['require("viem").createClient({ ccipRead: false })', 0],
		['const { createClient } = await import("viem")', 1],
		['const { createClient } = await import("redis")', 0],
		['viem["createPublicClient"]({ transport })', 1],
		["viem?.createPublicClient({ transport })", 1],
		["const { createPublicClient: make } = viem", 1],
		['export { createPublicClient } from "viem"', 1],
		['export { createClient } from "viem"', 1],
		['export { createClient } from "redis"', 0],
		['export * from "viem"', 1],
		['export * as v from "viem"', 1],
		['import { createTestClient } from "viem"\ncreateTestClient({ mode: "anvil", transport })', 1],
		['import { createTestClient as anvil } from "viem"\nanvil({ mode: "anvil", transport })', 1],
		['viem["createTestClient"]({ mode: "anvil", transport })', 1],
		['import { createBundlerClient } from "viem/account-abstraction"\ncreateBundlerClient({ ccipRead: false, transport })', 1],
		['import { createPaymasterClient as pay } from "viem/account-abstraction"\npay({ transport })', 1],
		['import { createClientResolver } from "viem"\ncreateClientResolver({ chains })', 1],
	]
	const found = [
		...cases.map(([code, want]) => [code, imports + code, want] as const),
		...spelled.map(([code, want]) => [code, code, want] as const),
	]
		.map(([code, text, want]) => [code, ccipProblems("x.ts", text).length, want])
		.filter(([, got, want]) => got !== want)
	expect(found).toEqual([])
	expect(ccipProblems("x.ts", 'import { createTestClient as t } from "viem"\nt({ mode: "anvil", transport })', true)).toEqual([])
})

test("a package's exports reach the test files they name and what those import relatively", () => {
	const files: Record<string, string> = {
		"packages/a/package.json": JSON.stringify({
			exports: { ".": "./src/index.ts", "./testing": { bun: "./test/support/testing.ts" } },
		}),
		"packages/a/src/index.ts": "",
		"packages/a/test/support/testing.ts": 'export { seed } from "./seed.ts"\nexport { x } from "../../src/index.ts"',
		"packages/a/test/support/seed.ts": 'import { y } from "./util"\nimport "./style.css"',
		"packages/a/test/support/util.ts": 'const z = await import("./lazy.js")',
		"packages/a/test/support/lazy.ts": "",
		"packages/a/test/unit/a.test.ts": 'import { seed } from "../support/seed.ts"',
		"packages/b/package.json": JSON.stringify({ exports: "./test/missing.ts" }),
		"packages/c/package.json": JSON.stringify({ exports: { "./t": "./test/t.ts" } }),
		"packages/c/test/t.ts": 'import "./gone"',
	}
	const listed = new Set(Object.keys(files))
	const { reached, unresolved } = reachedTestFiles(
		listed,
		(f) => files[f] ?? "",
		(f) => parse(f, files[f] ?? ""),
	)
	expect([...reached].sort()).toEqual([
		"packages/a/test/support/lazy.ts",
		"packages/a/test/support/seed.ts",
		"packages/a/test/support/testing.ts",
		"packages/a/test/support/util.ts",
		"packages/c/test/t.ts",
	])
	expect(unresolved).toEqual(["packages/c/test/t.ts: cannot resolve ./gone"])
})

/** Every file git lists in the worktree, tracked or untracked and not ignored, less those deleted in it. */
function listedFiles(): Set<string> {
	const git = (...args: string[]) =>
		Bun.spawnSync(["git", "ls-files", "-z", ...args], { cwd: ROOT })
			.stdout.toString()
			.split("\0")
			.filter(Boolean)
	const deleted = new Set(git("--deleted"))
	return new Set(git("--cached", "--others", "--exclude-standard").filter((f) => !deleted.has(f)))
}

test("no viem client built outside tests leaves CCIP-read on", () => {
	const listed = listedFiles()
	const problems: string[] = []
	const parsed = new Map<string, ts.SourceFile | undefined>()
	const read = (f: string) => readFileSync(join(ROOT, f), "utf8")
	const load = (f: string) => {
		if (!parsed.has(f)) {
			try {
				parsed.set(f, parse(f, read(f)))
			} catch (e) {
				problems.push(`${f}: cannot be read: ${(e as Error).message}`)
				parsed.set(f, undefined)
			}
		}
		return parsed.get(f)
	}
	const { reached, unresolved } = reachedTestFiles(listed, read, load)
	problems.push(...unresolved)
	const files = [...listed].filter((f) => SOURCE.test(f) && f !== SELF && (!TEST.test(f) || reached.has(f)))
	expect(files.length).toBeGreaterThan(300)
	const testClients: string[] = []
	let calls = 0
	for (const f of files) {
		const sf = load(f)
		if (sf === undefined) continue
		calls += (sf.text.match(/\bcreate(?:Public|Wallet)?Client\s*[<(]/g) ?? []).length
		if (/\bcreateTestClient\s*[<(]/.test(sf.text)) testClients.push(f)
		problems.push(...problemsIn(sf, TEST_CLIENTS.includes(f)))
	}
	// Still reading the clients it guards: 45 calls outside tests when this test was written.
	expect(calls).toBeGreaterThan(30)
	expect(problems).toEqual([])
	expect(testClients).toEqual(TEST_CLIENTS)
})
