import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"

/**
 * Every module `src/batch.ts` loads at runtime, followed through relative imports. Clause-level
 * `import type` / `export type` is erased; any `import()` or `require()` counts as a load.
 */
function runtimeGraph(entry: string): { files: Set<string>; bare: Set<string> } {
	const files = new Set<string>()
	const bare = new Set<string>()
	const visit = (file: string) => {
		if (files.has(file)) return
		files.add(file)
		const src = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true)
		const follow = (spec: string) => (spec.startsWith(".") ? visit(resolve(dirname(file), `${spec}.ts`)) : bare.add(spec))
		for (const s of src.statements) {
			if (ts.isImportDeclaration(s) && !s.importClause?.isTypeOnly) follow((s.moduleSpecifier as ts.StringLiteral).text)
			if (ts.isExportDeclaration(s) && s.moduleSpecifier && !s.isTypeOnly) follow((s.moduleSpecifier as ts.StringLiteral).text)
		}
		const walk = (node: ts.Node): void => {
			if (
				ts.isCallExpression(node) &&
				(node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText() === "require")
			)
				bare.add("<dynamic>")
			ts.forEachChild(node, walk)
		}
		walk(src)
	}
	visit(resolve(__dirname, entry))
	return { files, bare }
}

describe("@pp/bridge-core/batch", () => {
	it("loads viem alone: no @aztec-labs, no pool-client, nothing dynamic", () => {
		expect([...runtimeGraph("batch.ts").bare].sort()).toEqual(["viem"])
	})
})
