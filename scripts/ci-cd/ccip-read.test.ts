import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import ts from "typescript"

/**
 * viem answers an `OffchainLookup` revert (EIP-3668) by fetching the URLs inside it unless the client was
 * built with `ccipRead: false`, so an endpoint or contract a client reads could send this process to a URL
 * of its choosing. Every client built outside tests turns it off in the object literal it is built from.
 * `createTestClient` cannot: its config type has no `ccipRead`. Its actions never eth_call, so each file
 * outside tests that builds one is listed in TEST_CLIENTS, and a new one fails here until someone checks
 * what it is extended with. viem's other client factories are refused outside tests.
 *
 * A test file is one by name alone (TEST_SUFFIXES, what the vitest and Playwright configs run); every other
 * source file counts, helpers and setup under `test/` or `e2e/` included. Untracked files that git does not
 * ignore count, and a file that cannot be read or parsed fails the guard.
 */
const ROOT = join(import.meta.dir, "..", "..")
const SELF = "scripts/ci-cd/ccip-read.test.ts"
const SOURCE = /\.[cm]?[jt]sx?$/
const TEST_SUFFIXES = [".test.ts", ".test.tsx", ".spec.ts", ".pw.ts"]
const VIEM = /^viem(?:\/|$)/
/** Test clients outside tests, each used only for anvil's own methods (setBalance, increaseTime, setNextBlockTimestamp, mine). */
const TEST_CLIENTS = [
	"packages/bridge-core/scripts/stack-actors.ts",
	"packages/bridge-core/test/integration/stack/support/actors.ts",
	"packages/pool-client/test/support/seed.ts",
]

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

const isTest = (file: string) => TEST_SUFFIXES.some((s) => file.endsWith(s))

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

/** `import("viem…")` or `require("viem…")`, awaited or parenthesized. */
function isViemLoad(e: ts.Expression): boolean {
	let x = e
	while (ts.isParenthesizedExpression(x) || ts.isAwaitExpression(x)) x = x.expression
	if (!ts.isCallExpression(x)) return false
	const loader = x.expression.kind === ts.SyntaxKind.ImportKeyword || textOf(x.expression) === "require"
	return loader && VIEM.test(textOf(x.arguments[0]) ?? "")
}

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
	const decl = ts.isExportSpecifier(n) ? n.parent.parent : ts.isExportDeclaration(n) ? n : undefined
	// A type-only export carries no value at run time.
	if (
		decl === undefined ||
		decl.isTypeOnly ||
		(ts.isExportSpecifier(n) && n.isTypeOnly) ||
		!VIEM.test(textOf(decl.moduleSpecifier) ?? "")
	)
		return undefined
	if (ts.isExportSpecifier(n) && kindOfName(textOf(n.propertyName ?? n.name), true))
		return "a factory re-exported; its callers are not checked"
	if (ts.isExportDeclaration(n) && (n.exportClause === undefined || ts.isNamespaceExport(n.exportClause)))
		return "viem's factories re-exported; their callers are not checked"
	return undefined
}

/** Imports only bind names, and types cannot build a client; an instantiation expression can. */
const skipped = (n: ts.Node) => ts.isImportDeclaration(n) || (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n))

/** The first syntax error in `sf`, if any. The parser recovers from them, so its tree may hide a call. */
function syntaxError(sf: ts.SourceFile): string | undefined {
	const d = (sf as unknown as { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics
	if (!Array.isArray(d)) return "the TypeScript parser no longer reports syntax errors where this guard reads them"
	return d.length === 0 ? undefined : ts.flattenDiagnosticMessageText(d[0].messageText, " ")
}

/**
 * Every factory call in `text` whose config leaves CCIP-read on, every use of a factory that is not a call
 * (passed, stored, destructured or re-exported), since what such a use builds cannot be checked here, every
 * test client unless `testClients` allows them, every other viem factory, and a syntax error; and how many
 * test clients the file builds.
 */
export function scan(file: string, text: string, testClients = false): { problems: string[]; testClientCalls: number } {
	const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kindOf(file))
	const syntax = syntaxError(sf)
	if (syntax !== undefined) return { problems: [`${file}: cannot be parsed: ${syntax}`], testClientCalls: 0 }
	const scope = scopeOf(sf)
	const problems: string[] = []
	let testClientCalls = 0
	const report = (node: ts.Node, why: string) => {
		const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
		problems.push(`${file}:${line + 1}: ${node.getText(sf).split("\n")[0]}: ${why}`)
	}
	const checkCall = (call: ts.CallExpression, kind: Kind) => {
		if (kind === "test") testClientCalls++
		const why = callProblem(call, kind, testClients)
		if (why !== undefined) report(call, why)
		call.arguments.forEach(visit)
	}
	const visit = (node: ts.Node): void => {
		if (skipped(node)) return
		const kind = ts.isCallExpression(node) ? factoryKind(node.expression, scope) : undefined
		if (kind !== undefined && ts.isCallExpression(node)) {
			checkCall(node, kind)
			return
		}
		const why = referenceProblem(node, scope)
		if (why === undefined) ts.forEachChild(node, visit)
		else report(node, why)
	}
	visit(sf)
	return { problems, testClientCalls }
}

/**
 * Scans every source file in `files` that is not a test file. `read` may throw; that file is then a problem.
 * Returns the problems, the files that build a test client and the factory calls seen.
 */
export function walk(files: readonly string[], read: (file: string) => string, testClients: readonly string[]) {
	const problems: string[] = []
	const builders: string[] = []
	let calls = 0
	const covered = files.filter((f) => SOURCE.test(f) && !isTest(f) && f !== SELF)
	for (const f of covered) {
		let text: string
		try {
			text = read(f)
		} catch (e) {
			problems.push(`${f}: cannot be read: ${(e as Error).message}`)
			continue
		}
		const r = scan(f, text, testClients.includes(f))
		calls += (text.match(/\bcreate(?:Public|Wallet)?Client\s*[<(]/g) ?? []).length
		if (r.testClientCalls > 0) builders.push(f)
		problems.push(...r.problems)
	}
	return { covered: covered.length, problems, builders, calls }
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
		['export { type createClient } from "viem"', 0],
		['export { createClient } from "redis"', 0],
		['export * from "viem"', 1],
		['export * from "viem/accounts"', 1],
		['export * as v from "viem"', 1],
		['export type * from "viem"', 0],
		['export type * as v from "viem"', 0],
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
		.map(([code, text, want]) => [code, scan("x.ts", text).problems.length, want])
		.filter(([, got, want]) => got !== want)
	expect(found).toEqual([])
	expect(scan("x.ts", 'import { createTestClient as t } from "viem"\nt({ mode: "anvil", transport })', true)).toEqual({
		problems: [],
		testClientCalls: 1,
	})
})

test("the walk covers every source file but test files by name, and fails on what it cannot read or parse", () => {
	const unflagged = 'import { createPublicClient, http } from "viem"\nexport const c = createPublicClient({ transport: http() })\n'
	const files: Record<string, string> = {
		"packages/a/src/barrel.ts": 'export * from "viem"\n',
		"packages/a/src/types.ts": 'export type * from "viem"\n',
		"packages/a/src/broken.ts": "export const = ;\n",
		"packages/a/src/anvil.ts":
			'import { createTestClient as anvil } from "viem"\nexport const t = anvil({ mode: "anvil", transport })\n',
		"packages/a/test/support/helper.ts": unflagged,
		"packages/a/e2e/setup.ts": unflagged,
		"packages/a/test/unit/client.test.ts": unflagged,
		"packages/a/test/unit/view.test.tsx": unflagged,
		"apps/b/e2e/flow.spec.ts": unflagged,
		"apps/b/e2e/wallet.pw.ts": unflagged,
		"packages/a/README.md": unflagged,
	}
	const r = walk(
		[...Object.keys(files), "packages/a/src/gone.ts"],
		(f) => {
			const text = files[f]
			if (text === undefined) throw new Error("EACCES: permission denied")
			return text
		},
		["packages/a/src/anvil.ts"],
	)
	expect(r.covered).toBe(7)
	expect(r.builders).toEqual(["packages/a/src/anvil.ts"])
	expect(r.problems.map((p) => p.split(":")[0])).toEqual([
		"packages/a/src/barrel.ts",
		"packages/a/src/broken.ts",
		"packages/a/test/support/helper.ts",
		"packages/a/e2e/setup.ts",
		"packages/a/src/gone.ts",
	])
})

/** Every file git lists in the worktree, tracked or untracked and not ignored, less those deleted in it. */
function listedFiles(): string[] {
	const git = (...args: string[]) =>
		Bun.spawnSync(["git", "ls-files", "-z", ...args], { cwd: ROOT })
			.stdout.toString()
			.split("\0")
			.filter(Boolean)
	const deleted = new Set(git("--deleted"))
	return git("--cached", "--others", "--exclude-standard").filter((f) => !deleted.has(f))
}

test("no viem client built outside tests leaves CCIP-read on", () => {
	const r = walk(listedFiles(), (f) => readFileSync(join(ROOT, f), "utf8"), TEST_CLIENTS)
	expect(r.covered).toBeGreaterThan(500)
	// Still reading the clients it guards: 51 calls outside tests when this test was written.
	expect(r.calls).toBeGreaterThan(40)
	expect(r.problems).toEqual([])
	expect(r.builders).toEqual(TEST_CLIENTS)
})
