import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import ts from "typescript"

/**
 * viem's own `http` transport reads an answer's body after its timeout is cleared, so a body that stalls after its
 * headers holds the read for good. The workspaces that read an Ethereum RPC in production build every transport with
 * `@pp/l1-http`'s `boundedHttp`, and this refuses viem's `http` anywhere in their sources: a named import or re-export
 * of it, or a namespace import of viem that could reach it. Test files are skipped by name; scripts and e2e, which talk
 * to a local anvil, live outside these directories.
 */
const ROOT = join(import.meta.dir, "..", "..")
const DIRS = ["packages/pool-client/src", "packages/bridge-core/src", "packages/asp-bot/src", "apps/web/src"]
const SOURCE = /\.[cm]?[jt]sx?$/
const TEST = /\.(test|spec)\.[cm]?[jt]sx?$/
const VIEM = /^viem(?:\/|$)/

const fromViem = (s: ts.Statement): s is ts.ImportDeclaration | ts.ExportDeclaration =>
	(ts.isImportDeclaration(s) || ts.isExportDeclaration(s)) &&
	s.moduleSpecifier !== undefined &&
	ts.isStringLiteral(s.moduleSpecifier) &&
	VIEM.test(s.moduleSpecifier.text)

/** The nodes of one import or export from viem that can reach its `http`, each with the reason. */
function reaches(s: ts.ImportDeclaration | ts.ExportDeclaration): [ts.Node, string][] {
	const bindings = ts.isImportDeclaration(s) ? s.importClause?.namedBindings : s.exportClause
	if (bindings === undefined) return ts.isExportDeclaration(s) ? [[s, "re-exports all of viem"]] : []
	if (ts.isNamespaceImport(bindings) || ts.isNamespaceExport(bindings)) return [[s, "takes viem as a namespace"]]
	const named = bindings.elements as ts.NodeArray<ts.ImportSpecifier | ts.ExportSpecifier>
	return named.filter((e) => (e.propertyName ?? e.name).text === "http").map((e) => [e, "names viem's http"])
}

/** Each place in `text` that can reach viem's `http`, as `file:line: reason`. */
export function viemHttp(file: string, text: string): string[] {
	const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
	return sf.statements
		.filter(fromViem)
		.flatMap(reaches)
		.map(([n, why]) => `${file}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}: ${why}`)
}

test("the matcher catches viem's http however it is named, and passes viem's other names and other modules' http", () => {
	const caught = [
		`import { http } from "viem"`,
		`import { createPublicClient, http as h } from "viem"`,
		`import * as viem from "viem"`,
		`export { http } from "viem"`,
		`export * from "viem"`,
		`import { http } from "viem/utils"`,
	]
	for (const line of caught) expect(viemHttp("f.ts", line), line).toHaveLength(1)
	const passed = [
		`import { createPublicClient, type HttpTransport } from "viem"`,
		`import type { Transport } from "viem"`,
		`import http from "node:http"`,
		`import { http } from "./local"`,
		`import "viem"`,
	]
	for (const line of passed) expect(viemHttp("f.ts", line), line).toEqual([])
})

test("no production source that reads an Ethereum RPC builds viem's own http transport", () => {
	const listed = Bun.spawnSync(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...DIRS], { cwd: ROOT })
	expect(listed.exitCode).toBe(0)
	const files = listed.stdout
		.toString()
		.split("\0")
		.filter((f) => SOURCE.test(f) && !TEST.test(f))
	for (const dir of DIRS)
		expect(
			files.some((f) => f.startsWith(`${dir}/`)),
			dir,
		).toBe(true)
	expect(files.flatMap((f) => viemHttp(f, readFileSync(join(ROOT, f), "utf8")))).toEqual([])
})
