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
 * pass `redirect: "error"` in literal options.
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

/** `s` imports from `@pp/l1-http`. */
const fromL1Http = (s: ts.Statement): s is ts.ImportDeclaration =>
	ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier) && s.moduleSpecifier.text === L1_HTTP

/** The local names `sf` binds to `@pp/l1-http`'s `boundedHttp` (`direct`) and to the module as a namespace (`spaces`). */
function boundedNames(sf: ts.SourceFile): { direct: Set<string>; spaces: Set<string> } {
	const direct = new Set<string>()
	const spaces = new Set<string>()
	for (const b of sf.statements.filter(fromL1Http).map((s) => s.importClause?.namedBindings)) {
		if (b && ts.isNamespaceImport(b)) spaces.add(b.name.text)
		else for (const e of b?.elements ?? []) if ((e.propertyName ?? e.name).text === "boundedHttp") direct.add(e.name.text)
	}
	return { direct, spaces }
}

/** `options` is an object literal, without a spread that could override it, whose `redirect` is the string "error". */
function refusesRedirects(options: ts.Expression | undefined): boolean {
	if (options === undefined || !ts.isObjectLiteralExpression(options)) return false
	if (options.properties.some(ts.isSpreadAssignment)) return false
	return options.properties.some(
		(p) =>
			ts.isPropertyAssignment(p) &&
			p.name.getText() === "redirect" &&
			ts.isStringLiteralLike(p.initializer) &&
			p.initializer.text === "error",
	)
}

/** `n` names the imported `boundedHttp`: a bare local name (not its import, not a member name), or `namespace.boundedHttp`. */
function namesBounded(n: ts.Node, names: { direct: Set<string>; spaces: Set<string> }): boolean {
	if (ts.isPropertyAccessExpression(n))
		return ts.isIdentifier(n.expression) && names.spaces.has(n.expression.text) && n.name.text === "boundedHttp"
	if (!ts.isIdentifier(n) || !names.direct.has(n.text) || ts.isImportSpecifier(n.parent)) return false
	return !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)
}

/** Each use in `text` of `boundedHttp` other than a call whose options refuse redirects, as `file:line: reason`. */
export function followsRedirects(file: string, text: string): string[] {
	const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
	const names = boundedNames(sf)
	const found: ts.Node[] = []
	const visit = (n: ts.Node): void => {
		const call = n.parent !== undefined && ts.isCallExpression(n.parent) && n.parent.expression === n ? n.parent : undefined
		if (namesBounded(n, names) && !refusesRedirects(call?.arguments[1])) found.push(n)
		ts.forEachChild(n, visit)
	}
	visit(sf)
	const line = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1
	return found.map((n) => `${file}:${line(n)}: a bounded transport without redirect: "error" in its literal options`)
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

test("the redirect matcher catches a bounded transport that may follow redirects, however it is named", () => {
	const imp = `import { boundedHttp } from "${L1_HTTP}";`
	const caught = [
		`${imp} boundedHttp(u, { timeout: 1 })`,
		`${imp} boundedHttp(u, { timeout: 1, redirect: "follow" })`,
		`${imp} boundedHttp(u, o)`,
		`${imp} boundedHttp(u, { redirect: "error", ...o })`,
		`${imp} const f = boundedHttp`,
		`import { boundedHttp as b } from "${L1_HTTP}"; b(u, { timeout: 1 })`,
		`import * as h from "${L1_HTTP}"; h.boundedHttp(u, { timeout: 1 })`,
	]
	for (const line of caught) expect(followsRedirects("f.ts", line), line).toHaveLength(1)
	const passed = [
		`${imp} boundedHttp(u, { timeout: 1, redirect: "error" })`,
		`import { boundedHttp as b } from "${L1_HTTP}"; b(u, { redirect: "error", timeout: 1 })`,
		`import * as h from "${L1_HTTP}"; h.boundedHttp(u, { timeout: 1, redirect: "error" })`,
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
