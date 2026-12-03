import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import ts from "typescript"

/**
 * viem's own `http` transport reads an answer's body after its timeout is cleared, so a body that stalls after its
 * headers holds the read for good. The workspaces that read an Ethereum RPC in production build every transport with
 * `@pp/l1-http`'s `boundedHttp`, and this refuses direct use of viem's HTTP client anywhere in their sources: a named
 * import or re-export of `http`, `getHttpRpcClient` or `rpc`, viem taken as a namespace or re-exported whole, and viem loaded
 * at run time (`import()`, `require`, `import x = require`). A module of ours that re-exports viem's `http` from outside
 * these paths is not seen. Test files are skipped by name. bridge-core's deploy entry and its client factory are in, since
 * the testnet deploy CLI drives them against Sepolia; its other scripts and e2e, which talk to a local anvil, and the
 * testnet rehearsal are out. In the operator paths, whose endpoints are all pinned, each `boundedHttp` call must also
 * pass `redirect: "error"` in literal options. That rule sees only calls written in these paths: a transport built
 * elsewhere and used here (bridge-core's and pool-client's factories, which the canary uses), a relative import of
 * l1-http's source, `createRequire` or `module.require`, and a non-literal `import()` pass it.
 */
const ROOT = join(import.meta.dir, "..", "..")
const PATHS = [
	"packages/pool-client/src",
	"packages/bridge-core/src",
	"packages/bridge-core/scripts/deploy",
	"packages/bridge-core/scripts/script-bootstrap.ts",
	"packages/asp-bot/src",
	"apps/web/src",
	"packages/testnet/src",
]
const EXCLUDED = ["packages/testnet/src/rehearse"]
/** Where every endpoint is an operator's pinned one, so a bounded transport there must refuse a redirect too. */
const OPERATOR = [
	"packages/bridge-core/scripts/deploy",
	"packages/bridge-core/scripts/script-bootstrap.ts",
	"packages/asp-bot/src",
	"packages/testnet/src",
]
const L1_HTTP = "@pp/l1-http"
const SOURCE = /\.[cm]?[jt]sx?$/
const TEST = /\.(test|spec)\.[cm]?[jt]sx?$/
const VIEM = /^viem(?:\/|$)/
/** viem's `http` transport, its raw client, and `viem/utils`' `rpc`, whose `rpc.http` posts through that client. */
const HTTP_NAMES: ReadonlySet<string> = new Set(["http", "getHttpRpcClient", "rpc"])

const isViem = (n: ts.Node | undefined): boolean => n !== undefined && ts.isStringLiteralLike(n) && VIEM.test(n.text)

/** What one static import or export from viem names that reaches its HTTP client, each with the reason. */
function declared(s: ts.ImportDeclaration | ts.ExportDeclaration): [ts.Node, string][] {
	const bindings = ts.isImportDeclaration(s) ? s.importClause?.namedBindings : s.exportClause
	if (bindings === undefined) return ts.isExportDeclaration(s) ? [[s, "re-exports all of viem"]] : []
	if (ts.isNamespaceImport(bindings) || ts.isNamespaceExport(bindings)) return [[s, "takes viem as a namespace"]]
	const named = bindings.elements as ts.NodeArray<ts.ImportSpecifier | ts.ExportSpecifier>
	return named.filter((e) => HTTP_NAMES.has((e.propertyName ?? e.name).text)).map((e) => [e, "names viem's HTTP client"])
}

/** What node `n` itself does that can reach viem's HTTP client, each with the reason. */
function reaches(n: ts.Node): [ts.Node, string][] {
	if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && isViem(n.moduleSpecifier)) return declared(n)
	if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference) && isViem(n.moduleReference.expression))
		return [[n, "requires viem"]]
	if (!ts.isCallExpression(n) || !isViem(n.arguments[0])) return []
	if (n.expression.kind === ts.SyntaxKind.ImportKeyword) return [[n, "imports viem at run time"]]
	return ts.isIdentifier(n.expression) && n.expression.text === "require" ? [[n, "requires viem"]] : []
}

/** Each place in `text` that can reach viem's HTTP client, as `file:line: reason`. */
export function viemHttp(file: string, text: string): string[] {
	const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
	const found: [ts.Node, string][] = []
	const visit = (n: ts.Node): void => {
		found.push(...reaches(n))
		ts.forEachChild(n, visit)
	}
	visit(sf)
	return found.map(([n, why]) => `${file}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}: ${why}`)
}

const isL1Http = (n: ts.Node | undefined): boolean => n !== undefined && ts.isStringLiteralLike(n) && n.text === L1_HTTP

/** The local names `sf`'s named imports bind to `@pp/l1-http`'s `boundedHttp`. */
function boundedNames(sf: ts.SourceFile): Set<string> {
	const names = new Set<string>()
	for (const s of sf.statements) {
		if (!ts.isImportDeclaration(s) || !isL1Http(s.moduleSpecifier)) continue
		const b = s.importClause?.namedBindings
		if (b && ts.isNamedImports(b))
			for (const e of b.elements) if ((e.propertyName ?? e.name).text === "boundedHttp") names.add(e.name.text)
	}
	return names
}

/** What node `n` does with `@pp/l1-http` that this check cannot follow: a namespace, a re-export or a load at run time. */
function escapes(n: ts.Node): string | undefined {
	if (
		ts.isImportDeclaration(n) &&
		isL1Http(n.moduleSpecifier) &&
		n.importClause?.namedBindings &&
		ts.isNamespaceImport(n.importClause.namedBindings)
	)
		return "takes @pp/l1-http as a namespace"
	if (ts.isExportDeclaration(n) && isL1Http(n.moduleSpecifier)) return "re-exports @pp/l1-http"
	if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference) && isL1Http(n.moduleReference.expression))
		return "requires @pp/l1-http"
	if (!ts.isCallExpression(n) || !isL1Http(n.arguments[0])) return undefined
	if (n.expression.kind === ts.SyntaxKind.ImportKeyword) return "imports @pp/l1-http at run time"
	return ts.isIdentifier(n.expression) && n.expression.text === "require" ? "requires @pp/l1-http" : undefined
}

/** A property's key as written, or undefined for a computed or absent one. */
const keyOf = (p: ts.ObjectLiteralElementLike): string | undefined =>
	p.name !== undefined && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name) || ts.isNumericLiteral(p.name))
		? p.name.text
		: undefined

/** `options` is an object literal with one `redirect`, the string "error", and no spread or computed key that could set it again. */
function refusesRedirects(options: ts.Expression | undefined): boolean {
	if (options === undefined || !ts.isObjectLiteralExpression(options)) return false
	if (options.properties.some((p) => ts.isSpreadAssignment(p) || keyOf(p) === undefined)) return false
	const redirect = options.properties.filter((p) => keyOf(p) === "redirect")
	const [only] = redirect
	return (
		redirect.length === 1 &&
		only !== undefined &&
		ts.isPropertyAssignment(only) &&
		ts.isStringLiteralLike(only.initializer) &&
		only.initializer.text === "error"
	)
}

/** `n` is a use of the imported `boundedHttp`: a local name that is neither its import nor a member's name. */
const usesBounded = (n: ts.Node, names: Set<string>): boolean =>
	ts.isIdentifier(n) &&
	names.has(n.text) &&
	!ts.isImportSpecifier(n.parent) &&
	!(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)

/** What in `text` can build a bounded transport that follows redirects, as `file:line: reason`. */
export function followsRedirects(file: string, text: string): string[] {
	const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
	const names = boundedNames(sf)
	const found: [ts.Node, string][] = []
	const visit = (n: ts.Node): void => {
		const escaped = escapes(n)
		if (escaped) found.push([n, escaped])
		const call = n.parent !== undefined && ts.isCallExpression(n.parent) && n.parent.expression === n ? n.parent : undefined
		if (usesBounded(n, names) && !refusesRedirects(call?.arguments[1]))
			found.push([n, `boundedHttp without redirect: "error" in its literal options`])
		ts.forEachChild(n, visit)
	}
	visit(sf)
	return found.map(([n, why]) => `${file}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}: ${why}`)
}

/** The source files, tests left out, that git lists under `paths` but not under `excluded`; each path must hold one. */
function sourcesUnder(paths: readonly string[], excluded: readonly string[]): string[] {
	const pathspecs = [...paths, ...excluded.map((p) => `:(exclude)${p}`)]
	const listed = Bun.spawnSync(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...pathspecs], { cwd: ROOT })
	expect(listed.exitCode).toBe(0)
	const files = listed.stdout
		.toString()
		.split("\0")
		.filter((f) => SOURCE.test(f) && !TEST.test(f))
	for (const path of paths)
		expect(
			files.some((f) => f === path || f.startsWith(`${path}/`)),
			path,
		).toBe(true)
	expect(files.some((f) => excluded.some((p) => f.startsWith(`${p}/`)))).toBe(false)
	return files
}

test("the matcher catches viem's HTTP client however it is reached, and passes viem's other names and other modules", () => {
	const caught = [
		`import { http } from "viem"`,
		`import { createPublicClient, http as h } from "viem"`,
		`import * as viem from "viem"`,
		`export { http } from "viem"`,
		`export * from "viem"`,
		`import { http } from "viem/utils"`,
		`import { getHttpRpcClient } from "viem/utils"`,
		`import { rpc } from "viem/utils"; rpc.http("https://rpc.example", { body: {} })`,
		`async function f() { const { http } = await import("viem") }`,
		`const viem = require("viem")`,
		`import viem = require("viem")`,
	]
	for (const line of caught) expect(viemHttp("f.ts", line), line).toHaveLength(1)
	const passed = [
		`import { createPublicClient, type HttpTransport } from "viem"`,
		`import type { Transport } from "viem"`,
		`import http from "node:http"`,
		`import { http } from "./local"`,
		`import "viem"`,
		`async function f() { await import("./local") }`,
		`const http = require("node:http")`,
	]
	for (const line of passed) expect(viemHttp("f.ts", line), line).toEqual([])
})

test("no production source that reads an Ethereum RPC builds viem's own HTTP client", () => {
	const files = sourcesUnder(PATHS, EXCLUDED)
	expect(files.flatMap((f) => viemHttp(f, readFileSync(join(ROOT, f), "utf8")))).toEqual([])
})

test("the redirect matcher catches a bounded transport that may follow redirects, however it is named or reached", () => {
	const imp = `import { boundedHttp } from "${L1_HTTP}";`
	const caught = [
		`${imp} boundedHttp(u, { timeout: 1 })`,
		`${imp} boundedHttp(u, { timeout: 1, redirect: "follow" })`,
		`${imp} boundedHttp(u, o)`,
		`${imp} boundedHttp(u, { redirect: "error", ...o })`,
		`${imp} boundedHttp(u, { redirect: "error", redirect: "follow" })`,
		`${imp} boundedHttp(u, { redirect: "error", ["redirect"]: "follow" })`,
		`${imp} boundedHttp(u, { redirect: "error", [k]: v })`,
		`${imp} const f = boundedHttp`,
		`import { boundedHttp as b } from "${L1_HTTP}"; b(u, { timeout: 1 })`,
		`import * as h from "${L1_HTTP}"`,
		`export { boundedHttp } from "${L1_HTTP}"`,
		`export * from "${L1_HTTP}"`,
		`async function f() { await import("${L1_HTTP}") }`,
		`const h = require("${L1_HTTP}")`,
		`import h = require("${L1_HTTP}")`,
	]
	for (const line of caught) expect(followsRedirects("f.ts", line), line).toHaveLength(1)
	const passed = [
		`${imp} boundedHttp(u, { timeout: 1, redirect: "error" })`,
		`${imp} boundedHttp(u, { "redirect": "error", timeout: 1 })`,
		`import { boundedHttp as b } from "${L1_HTTP}"; b(u, { redirect: "error", timeout: 1 })`,
		`${imp} other.boundedHttp(u, {})`,
		`import { BOUNDED_HTTP_KEY } from "${L1_HTTP}"; const k = BOUNDED_HTTP_KEY`,
		`function boundedHttp(u, o) {} boundedHttp(u, {})`,
	]
	for (const line of passed) expect(followsRedirects("f.ts", line), line).toEqual([])
})

test("every bounded transport in the operator paths refuses redirects", () => {
	const files = sourcesUnder(OPERATOR, EXCLUDED)
	expect(files.flatMap((f) => followsRedirects(f, readFileSync(join(ROOT, f), "utf8")))).toEqual([])
})
