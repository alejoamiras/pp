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
 * testnet rehearsal are out.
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
	const excluded = EXCLUDED.map((p) => `:(exclude)${p}`)
	const listed = Bun.spawnSync(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...PATHS, ...excluded], {
		cwd: ROOT,
	})
	expect(listed.exitCode).toBe(0)
	const files = listed.stdout
		.toString()
		.split("\0")
		.filter((f) => SOURCE.test(f) && !TEST.test(f))
	for (const path of PATHS)
		expect(
			files.some((f) => f === path || f.startsWith(`${path}/`)),
			path,
		).toBe(true)
	expect(files.some((f) => EXCLUDED.some((p) => f.startsWith(`${p}/`)))).toBe(false)
	expect(files.flatMap((f) => viemHttp(f, readFileSync(join(ROOT, f), "utf8")))).toEqual([])
})
