import { expect, test } from "bun:test"
import ts from "typescript"
import { liveRepo } from "./import-graph"

/**
 * A `Constrained<T>` certifies that a value was checked against a constrained root, so only `@pp/tee-policy`'s brand
 * module may cast into it. Everywhere else, on the TypeScript syntax tree, this refuses an `as` or `<T>` cast whose type
 * names `Constrained` (a type reference, or the right side of a qualified name or an `import()` type), an import or
 * export that renames it, and a type alias built on it. It parses without a type checker, so a cast to a type that
 * carries the brand without naming it (an interface, a type parameter, `never`) is out of its reach.
 */
const BRAND_MODULE = "packages/tee-policy/src/constrained.ts"
const BRAND = "Constrained"
/** An identifier spells `Constrained` in the raw text, or through a `\u` escape; a file with neither cannot name it. */
const MAY_NAME = /Constrained|\\u/

const isBrandName = (node: ts.Node) =>
	ts.isIdentifier(node) &&
	node.text === BRAND &&
	(ts.isTypeReferenceNode(node.parent) ||
		ts.isImportTypeNode(node.parent) ||
		(ts.isQualifiedName(node.parent) && node.parent.right === node))

const namesBrand = (node: ts.Node): boolean => isBrandName(node) || (ts.forEachChild(node, namesBrand) ?? false)

function mintReason(node: ts.Node): string | undefined {
	if ((ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) && namesBrand(node.type)) return "casts into Constrained"
	if ((ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) && node.propertyName?.text === BRAND && node.name.text !== BRAND)
		return "renames Constrained"
	if (ts.isTypeAliasDeclaration(node) && namesBrand(node.type)) return "aliases a type that names Constrained"
	return undefined
}

/** Each place in `files` outside the brand module that can mint a `Constrained`, as `path:line reason`. */
export function brandMints(files: Record<string, string>): string[] {
	return Object.entries(files).flatMap(([path, text]) => {
		if (path === BRAND_MODULE || !MAY_NAME.test(text)) return []
		const kind = path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
		const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind)
		const hits: string[] = []
		const visit = (node: ts.Node): void => {
			const reason = mintReason(node)
			if (reason !== undefined) hits.push(`${path}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1} ${reason}`)
			ts.forEachChild(node, visit)
		}
		visit(source)
		return hits
	})
}

test("brandMints flags every cast, rename and alias into Constrained but the brand module's, and no comment or string", () => {
	const bad = {
		"a.ts": "const r = x as unknown as Constrained<Fr>",
		"b.ts": "const r = <Constrained<Fr>>x",
		"c.ts": `import type * as C from "@pp/tee-policy/constrained"\nconst r = x as C.Constrained<Fr>`,
		"d.ts": "const r = x as unknown as { r: Constrained<Fr> }",
		"e.ts": "const r = x as undefined | Constrained<Fr>",
		"f.ts": "const r = x as /* c */ Constrained<Fr>",
		"g.ts": `import type { Constrained as C } from "@pp/tee-policy/constrained"\nconst r = x as C<Fr>`,
		"h.ts": `export type { Constrained as Checked } from "@pp/tee-policy/constrained"`,
		"i.ts": "type Mine<T> = Constrained<T>\nconst r = x as Mine<Fr>",
		"j.ts": `const r = x as import("@pp/tee-policy/constrained").Constrained<Fr>`,
		"k.ts": "const r = x as Constr\\u0061ined<Fr>",
		"l.tsx": "const r = (x as Constrained<Fr>)\nconst e = <div />",
	}
	expect(brandMints(bad)).toEqual([
		"a.ts:1 casts into Constrained",
		"b.ts:1 casts into Constrained",
		"c.ts:2 casts into Constrained",
		"d.ts:1 casts into Constrained",
		"e.ts:1 casts into Constrained",
		"f.ts:1 casts into Constrained",
		"g.ts:1 renames Constrained",
		"h.ts:1 renames Constrained",
		"i.ts:1 aliases a type that names Constrained",
		"j.ts:1 casts into Constrained",
		"k.ts:1 casts into Constrained",
		"l.tsx:1 casts into Constrained",
	])
	const fine = {
		[BRAND_MODULE]: "export function publicInput<T>(value: T): Constrained<T> {\n\treturn value as Constrained<T>\n}",
		"ok.ts": [
			`import { type Constrained, markConstrained } from "@pp/tee-policy/constrained"`,
			"// const r = x as Constrained<Fr>",
			`const s = "x as Constrained<Fr>"`,
			"const t = `y as Constrained<Fr>`",
			"const r: Constrained<Fr> = markConstrained(x, 'root')",
			"const u = r as Fr",
		].join("\n"),
	}
	expect(brandMints(fine)).toEqual([])
})

test("only the brand module casts into, renames or aliases Constrained", () => {
	const repo = liveRepo()
	const files = Object.fromEntries(
		repo.sources.filter((f) => f.startsWith("packages/") || f.startsWith("apps/")).map((f) => [f, repo.read(f)]),
	)
	expect(files[BRAND_MODULE]).toBeDefined()
	expect(brandMints(files)).toEqual([])
})
