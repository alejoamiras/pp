import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

/**
 * Removes comments (nested block comments included, as Noir nests them) and hex-encodes every string
 * literal, raw strings included, then flattens whitespace: as `check-sole-consumer.sh` cleans a source,
 * so neither a comment nor a string can hide or fake code.
 */
export function clean(s: string): string {
	let out = ""
	let i = 0
	while (i < s.length) {
		const [piece, next] = lexeme(s, i)
		out += piece
		i = next
	}
	return out.replace(/\s+/g, " ")
}

const hex = (t: string) => `"x${Buffer.from(t, "utf8").toString("hex")}"`

function lexeme(s: string, i: number): [string, number] {
	const two = s.slice(i, i + 2)
	if (two === "/*") return [" ", afterBlockComment(s, i)]
	if (two === "//") {
		const j = s.indexOf("\n", i)
		return ["", j < 0 ? s.length : j]
	}
	return rawString(s, i) ?? (s[i] === '"' ? quoted(s, i) : [s[i] ?? "", i + 1])
}

/** `null` when no raw string (`r#"…"#`) opens at `i`. */
function rawString(s: string, i: number): [string, number] | null {
	const raw = /^r(#*)"/.exec(s.slice(i, i + 300))
	if (!raw || (i > 0 && /\w/.test(s[i - 1] ?? ""))) return null
	const hashes = raw[1] ?? ""
	const end = `"${hashes}`
	const from = i + hashes.length + 2
	const j = s.indexOf(end, from)
	const close = j < 0 ? s.length : j
	return [hex(s.slice(from, close)), close + end.length]
}

function quoted(s: string, i: number): [string, number] {
	let j = i + 1
	while (j < s.length && s[j] !== '"') j += s[j] === "\\" ? 2 : 1
	return [hex(s.slice(i + 1, j)), j + 1]
}

function afterBlockComment(s: string, i: number): number {
	let depth = 0
	let j = i
	while (j < s.length) {
		const two = s.slice(j, j + 2)
		if (two === "/*") depth++
		else if (two === "*/") depth--
		j += two === "/*" || two === "*/" ? 2 : 1
		if (depth === 0) return j
	}
	return j
}

/** What the first `fn <name>(` in `code` encloses in its parameter list (`(`) or body (`{`); `null` when absent. */
export function part(code: string, name: string, open: "(" | "{"): string | null {
	const at = new RegExp(`\\bfn ${name} ?\\(`).exec(code)
	if (!at) return null
	const close = open === "(" ? ")" : "}"
	const from = code.indexOf(open, at.index)
	let depth = 0
	for (let j = from; j < code.length; j++) {
		if (code[j] === open) depth++
		else if (code[j] === close && --depth === 0) return code.slice(from + 1, j)
	}
	return null
}

/** `code` with every nested block blanked, positions kept: what runs at the top level of a body. */
export function topLevel(code: string): string {
	let depth = 0
	return [...code]
		.map((c) => {
			if (c === "{") depth++
			const kept = depth > 0 ? " " : c
			if (c === "}") depth--
			return kept
		})
		.join("")
}

/** Every Noir source under `root` outside build output, cleaned, by `/`-separated path relative to `root`. */
export function sources(root: string): Map<string, string> {
	const files = readdirSync(root, { recursive: true, encoding: "utf8" })
		.map((f) => f.replaceAll("\\", "/"))
		.filter((f) => f.endsWith(".nr") && !f.includes("/target/"))
	return new Map(files.map((f) => [f, clean(readFileSync(join(root, f), "utf8"))]))
}

/** `path:fn` for each call of one of `names` outside a `#[test]` function, `fn` being the function it is in; sorted, unique. */
export function callers(all: Map<string, string>, ...names: string[]): string[] {
	const call = new RegExp(`(?<!\\bfn )\\b(${names.join("|")}) ?\\(`, "g")
	const found = [...all].flatMap(([path, code]) =>
		[...code.matchAll(call)].flatMap((m) => {
			const before = code.slice(0, m.index)
			const fn = [...before.matchAll(/\bfn (\w+)/g)].at(-1)
			const head = before.slice(0, fn?.index).split(/[;}]/).at(-1) ?? ""
			return /#\[test\b/.test(head) ? [] : [`${path}:${fn?.[1]}`]
		}),
	)
	return [...new Set(found)].sort()
}

/** How many top-level statements of `fn`'s body call `name`, bare or bound by a `let`; `null` unless `code` defines `fn` once. */
export function statements(code: string, fn: string, name: string): number | null {
	if (code.match(new RegExp(`\\bfn ${fn} ?\\(`, "g"))?.length !== 1) return null
	const body = topLevel(part(code, fn, "{") ?? "")
	return body.match(new RegExp(`(^|;) *(let \\w+ = )?${name} ?\\(`, "g"))?.length ?? 0
}

/** A function in cleaned code: its name, what precedes `fn` back to the last `;`, `{` or `}` (attributes and qualifiers), and its body's span. */
export interface NoirFn {
	name: string
	head: string
	open: number
	close: number
}

/** Every function with a body in cleaned `code`. */
export function functions(code: string): NoirFn[] {
	return [...code.matchAll(/\bfn (\w+)/g)].flatMap((m) => {
		const open = bodyOpen(code, m.index)
		if (open < 0) return []
		const before = code.slice(0, m.index)
		const boundary = Math.max(before.lastIndexOf(";"), before.lastIndexOf("{"), before.lastIndexOf("}"))
		return [{ name: m[1] as string, head: before.slice(boundary + 1), open, close: matching(code, open) }]
	})
}

/** The `{` that opens the body of the `fn` at `at`, or -1 when a `;` ends it first (a declaration). */
function bodyOpen(code: string, at: number): number {
	const params = code.indexOf("(", at)
	const after = matching(code, params, "(", ")")
	const brace = code.indexOf("{", after)
	const semi = code.indexOf(";", after)
	return brace >= 0 && (semi < 0 || brace < semi) ? brace : -1
}

function matching(code: string, from: number, open = "{", close = "}"): number {
	let depth = 0
	for (let j = from; j < code.length; j++) {
		if (code[j] === open) depth++
		else if (code[j] === close && --depth === 0) return j
	}
	return code.length
}

/**
 * `path:fn` for each occurrence of the word `name` that can run in a proof: outside `use` statements and
 * outside `#[test]` and `unconstrained` functions (constrained code cannot hand those a mutable context).
 * `fn` is empty for module-level items. Not deduplicated.
 */
export function uses(all: Map<string, string>, name: string): string[] {
	return [...all].flatMap(([path, raw]) => {
		const code = raw.replace(/\b(pub(\(\w+\))? )?use [^;]*;/g, (u) => " ".repeat(u.length))
		const fns = functions(code)
		return [...code.matchAll(new RegExp(`\\b${name}\\b`, "g"))].flatMap((m) => {
			const inside = fns.filter((f) => f.open < m.index && m.index < f.close).sort((a, b) => b.open - a.open)[0]
			if (inside && /#\[test\b|\bunconstrained\b/.test(inside.head)) return []
			return [`${path}:${inside?.name ?? ""}`]
		})
	})
}
