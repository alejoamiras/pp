import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { describe, expect, test } from "vitest"

// `pay_label` spends `owner`'s notes with no authorization witness, so its safety is a source property:
// only the token calls it, from one place, passing that call's own caller as `owner`.

const SRC = join(import.meta.dirname, "../../../contracts/bridge/aztec/labelled_token/src")

/**
 * Removes comments (nested block comments included, as Noir nests them) and hex-encodes every string
 * literal, raw strings included, then flattens whitespace: as `check-sole-consumer.sh` cleans a source,
 * so neither a comment nor a string can hide or fake code.
 */
function clean(s: string): string {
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

/** What the lexeme at `i` contributes, and where the next one starts. */
function lexeme(s: string, i: number): [string, number] {
	const two = s.slice(i, i + 2)
	if (two === "/*") return [" ", afterBlockComment(s, i)]
	if (two === "//") {
		const j = s.indexOf("\n", i)
		return ["", j < 0 ? s.length : j]
	}
	return rawString(s, i) ?? (s[i] === '"' ? quoted(s, i) : [s[i] ?? "", i + 1])
}

/** A raw string (`r#"…"#`) opening at `i`, hex-encoded; `null` when none opens there. */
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

/** The plain string literal opening at `i`, hex-encoded. */
function quoted(s: string, i: number): [string, number] {
	let j = i + 1
	while (j < s.length && s[j] !== '"') j += s[j] === "\\" ? 2 : 1
	return [hex(s.slice(i + 1, j)), j + 1]
}

/** The index just past the block comment opening at `i`, nested ones included. */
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

/** The body of the first `fn <name>(` in `code`, between its braces; `null` when absent. */
function body(code: string, name: string): string | null {
	const at = new RegExp(`\\bfn ${name} ?\\(`).exec(code)
	if (!at) return null
	const open = code.indexOf("{", at.index)
	let depth = 0
	for (let j = open; j < code.length; j++) {
		if (code[j] === "{") depth++
		else if (code[j] === "}" && --depth === 0) return code.slice(open + 1, j)
	}
	return null
}

/** Each violation of the pin over `sources` (file → cleaned code), production files only. */
function violations(sources: Record<string, string>): string[] {
	const found: string[] = []
	const all = Object.entries(sources)
	const decl = all.filter(([, c]) => /\bfn pay_label ?\(/.test(c))
	if (decl.length !== 1) return [`pay_label is declared ${decl.length} times`]
	const [, main] = decl[0] as [string, string]
	const at = (/\bfn pay_label ?\(/.exec(main) as RegExpExecArray).index
	const head = main.slice(0, at).split(/[;}]/).at(-1) ?? ""
	if (!/#\[only_self\]/.test(head)) found.push("pay_label lost #[only_self]")
	const uses = all.reduce((n, [, c]) => n + (c.match(/\bpay_label\b/g)?.length ?? 0), 0) - 1
	if (uses !== 1) found.push(`pay_label has ${uses} call sites, not 1`)
	const entry = body(main, "transfer_private_labels")
	const call = entry ? /\bpay_label ?\( ?([a-z_][a-z0-9_]*) ?,/.exec(entry) : null
	if (!call) return [...found, "transfer_private_labels does not call pay_label with a local as owner"]
	const owner = call[1] as string
	const lets = entry?.match(new RegExp(`\\blet (mut )?${owner}\\b[^;]*;`, "g")) ?? []
	if (lets.length !== 1 || lets[0] !== `let ${owner} = self.msg_sender();`)
		found.push(`${owner} is not bound exactly once, immutably, to self.msg_sender()`)
	if (new RegExp(`(^|[^.\\w])${owner} ?(=[^=]|[-+*/|&^]=)`).test((entry as string).replace(/\blet [^;]*;/g, "")))
		found.push(`${owner} is reassigned`)
	return found
}

function crate(): Record<string, string> {
	const out: Record<string, string> = {}
	for (const f of readdirSync(SRC, { recursive: true }) as string[]) {
		if (!f.endsWith(".nr") || relative(SRC, join(SRC, f)).startsWith("test")) continue
		out[f] = clean(readFileSync(join(SRC, f), "utf8"))
	}
	return out
}

describe("pay_label pin", () => {
	const real = crate()
	const main = real["main.nr"] as string
	const mutate = (from: string, to: string) => {
		expect(main).toContain(from)
		return { ...real, "main.nr": main.replace(from, to) }
	}

	test("the crate satisfies it", () => {
		expect(violations(real)).toEqual([])
	})

	test("it catches each way to break it", () => {
		expect(violations(mutate("#[only_self] fn pay_label", "fn pay_label"))).toContain("pay_label lost #[only_self]")
		expect(
			violations(
				mutate("fn transfer_public(", "fn transfer_public_x() { self.call_self.pay_label(a, b, 1, 2, p); } fn transfer_public("),
			),
		).toContain("pay_label has 2 call sites, not 1")
		expect(violations(mutate("let owner = self.msg_sender();", "let mut owner = self.msg_sender(); owner = to;"))).toHaveLength(2)
		expect(violations(mutate("let owner = self.msg_sender();", "let owner = to;"))).toEqual([
			"owner is not bound exactly once, immutably, to self.msg_sender()",
		])
	})

	test("comments and strings neither hide nor fake a call", () => {
		expect(clean('a // pay_label(x,\n/* /* pay_label */ */ b "pay_label(" c')).toBe(
			`a b "x${Buffer.from("pay_label(").toString("hex")}" c`,
		)
	})
})
