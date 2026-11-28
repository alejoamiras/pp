import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import ts from "typescript"

/**
 * viem answers an `OffchainLookup` revert (EIP-3668) by fetching the URLs inside it unless the client was
 * built with `ccipRead: false`, so an endpoint or contract a client reads could send this process to a URL
 * of its choosing. Every client built outside tests turns it off in the object literal it is built from.
 * `createTestClient` cannot: its config type has no `ccipRead`. Its actions never eth_call, so each call
 * outside tests is listed in TEST_CLIENTS, and a new one fails here until someone checks what it is extended with.
 * Untracked files that git does not ignore count, so a file is checked before its first commit.
 */
const ROOT = join(import.meta.dir, "..", "..")
const SOURCE = /\.[cm]?[jt]sx?$/
const TEST = /\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test\/|^apps\/web\/e2e\//
// Names no other library uses: a call by either name is checked wherever the name came from.
const DISTINCT = new Set(["createPublicClient", "createWalletClient"])
// `createClient` is a common name, so it counts only when it comes from viem.
const FROM_VIEM = new Set([...DISTINCT, "createClient"])
const VIEM = /^viem(?:\/|$)/
const TEST_CLIENT = "createTestClient"
/** Test clients outside tests, each used only for anvil's own methods (setBalance). */
const TEST_CLIENTS = ["packages/bridge-core/scripts/stack-actors.ts"]

type Scope = { names: Set<string>; modules: Set<string> }
type Ccip = "unset" | "off" | "other" | "overridable"
const WHY: Record<Exclude<Ccip, "off">, string> = {
	unset: "it does not set ccipRead: false",
	other: "its last ccipRead is not the literal false",
	overridable: "a spread or computed key after ccipRead: false can turn it back on",
}
const DYNAMIC = Symbol("computed key")

const kindOf = (file: string) => (file.endsWith("x") ? ts.ScriptKind.TSX : /\.[cm]?js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS)

const textOf = (n: ts.Node | undefined): string | undefined =>
	n !== undefined && (ts.isIdentifier(n) || ts.isStringLiteralLike(n) || ts.isPrivateIdentifier(n)) ? n.text : undefined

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
		const imported = textOf(el.propertyName ?? el.name) ?? ""
		if (DISTINCT.has(imported) || (fromViem && FROM_VIEM.has(imported))) scope.names.add(el.name.text)
	}
}

/** The names bound to a factory, and the names bound to a viem module object, anywhere in the file. */
function scopeOf(sf: ts.SourceFile): Scope {
	const scope: Scope = { names: new Set(DISTINCT), modules: new Set() }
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

/** Whether `name`, read off `object`, is a viem factory. */
const isMember = (object: ts.Expression | undefined, name: string | undefined, scope: Scope) =>
	name !== undefined && (DISTINCT.has(name) || (name === "createClient" && isModule(object, scope)))

function isFactory(n: ts.Node, scope: Scope): boolean {
	if (ts.isIdentifier(n)) return scope.names.has(n.text) && !nameSlot(n)
	if (ts.isPropertyAccessExpression(n)) return isMember(n.expression, n.name.text, scope)
	if (ts.isElementAccessExpression(n)) return isMember(n.expression, textOf(n.argumentExpression), scope)
	if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent)) {
		const decl = n.parent.parent
		return isMember(ts.isVariableDeclaration(decl) ? decl.initializer : undefined, textOf(n.propertyName ?? n.name), scope)
	}
	return false
}

/** Why a node that is not a factory call still reaches a factory, or undefined when it does not. */
function referenceProblem(n: ts.Node, scope: Scope): string | undefined {
	if (isFactory(n, scope)) return "a factory used without being called; what it builds cannot be checked"
	const from = ts.isExportSpecifier(n) ? n.parent.parent.moduleSpecifier : ts.isExportDeclaration(n) ? n.moduleSpecifier : undefined
	if (!VIEM.test(textOf(from) ?? "")) return undefined
	if (ts.isExportSpecifier(n) && FROM_VIEM.has(textOf(n.propertyName ?? n.name) ?? ""))
		return "a factory re-exported; its callers are not checked"
	if (ts.isExportDeclaration(n) && (n.exportClause === undefined || ts.isNamespaceExport(n.exportClause)))
		return "viem's factories re-exported; their callers are not checked"
	return undefined
}

/** Imports only bind names, and types cannot build a client; an instantiation expression can. */
const skipped = (n: ts.Node) => ts.isImportDeclaration(n) || (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n))

const isTestClient = (n: ts.Node) =>
	ts.isCallExpression(n) && textOf(ts.isPropertyAccessExpression(n.expression) ? n.expression.name : n.expression) === TEST_CLIENT

/**
 * Every factory call in `text` whose config leaves CCIP-read on, every use of a factory that is not a call
 * (passed, stored, destructured or re-exported), since what such a use builds cannot be checked here, and
 * every test client unless `testClients` allows them.
 */
export function ccipProblems(file: string, text: string, testClients = false): string[] {
	const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kindOf(file))
	const scope = scopeOf(sf)
	const problems: string[] = []
	const report = (node: ts.Node, why: string) => {
		const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
		problems.push(`${file}:${line + 1}: ${node.getText(sf).split("\n")[0]}: ${why}`)
	}
	const visit = (node: ts.Node): void => {
		if (skipped(node)) return
		if (ts.isCallExpression(node) && isFactory(node.expression, scope)) {
			const why = configProblem(node)
			if (why !== undefined) report(node, why)
			node.arguments.forEach(visit)
			return
		}
		if (!testClients && isTestClient(node))
			report(node, "a test client outside tests; list the file in TEST_CLIENTS once nothing extends it with eth_call")
		const why = referenceProblem(node, scope)
		if (why === undefined) ts.forEachChild(node, visit)
		else report(node, why)
	}
	visit(sf)
	return problems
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
	]
	const found = [
		...cases.map(([code, want]) => [code, imports + code, want] as const),
		...spelled.map(([code, want]) => [code, code, want] as const),
	]
		.map(([code, text, want]) => [code, ccipProblems("x.ts", text).length, want])
		.filter(([, got, want]) => got !== want)
	expect(found).toEqual([])
	expect(ccipProblems("x.ts", 'createTestClient({ mode: "anvil", transport })', true)).toEqual([])
})

test("no viem client built outside tests leaves CCIP-read on", () => {
	const files = Bun.spawnSync(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: ROOT })
		.stdout.toString()
		.split("\0")
		.filter((f) => SOURCE.test(f) && !TEST.test(f) && f !== "scripts/ci-cd/ccip-read.test.ts")
	expect(files.length).toBeGreaterThan(300)
	const problems: string[] = []
	const testClients: string[] = []
	let calls = 0
	for (const f of files) {
		let text: string
		try {
			text = readFileSync(join(ROOT, f), "utf8")
		} catch {
			continue
		}
		if (!/create(?:Public|Wallet|Test)?Client/.test(text)) continue
		calls += (text.match(/\bcreate(?:Public|Wallet)?Client\s*[<(]/g) ?? []).length
		if (/\bcreateTestClient\s*[<(]/.test(text)) testClients.push(f)
		problems.push(...ccipProblems(f, text, TEST_CLIENTS.includes(f)))
	}
	// Still reading the clients it guards: 43 calls outside tests when this test was written.
	expect(calls).toBeGreaterThan(30)
	expect(problems).toEqual([])
	expect(testClients).toEqual(TEST_CLIENTS)
})
