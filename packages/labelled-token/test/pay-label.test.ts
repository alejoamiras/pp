import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { describe, expect, test } from "vitest"

// `pay_label` spends `owner`'s notes with no authorization witness, so its safety is a source property:
// only the token calls it, by name and from one place, passing that call's own caller as `owner`, and it
// debits `owner` and no one else.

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
function part(code: string, name: string, open: "(" | "{"): string | null {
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
function topLevel(code: string): string {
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

const PARAMS = "owner: AztecAddress, to: AztecAddress, amount: u128, label: Field, path: LabelPath"
const BODY = "let _ = self.internal._checked_debit(owner, amount, label, path); self.storage.private_balances.at(to).add(label, amount);"
// A call built from a selector names no function in the source, and `clean` hex-encodes a signature string.
const BY_SELECTOR = /\b(FunctionSelector|from_signature|(static_)?call_(private|public)_function\w*)\b/

/** What `pay_label` itself must keep: its attribute, its parameters in order and its body. */
function declaration(main: string): string[] {
	const found: string[] = []
	const at = (/\bfn pay_label ?\(/.exec(main) as RegExpExecArray).index
	const head = main.slice(0, at).split(/[;}]/).at(-1) ?? ""
	if (!/#\[only_self\]/.test(head)) found.push("pay_label lost #[only_self]")
	if (part(main, "pay_label", "(")?.trim() !== PARAMS) found.push("pay_label's parameters changed")
	if (part(main, "pay_label", "{")?.trim() !== BODY) found.push("pay_label's body changed")
	return found
}

/** How the entry's one call passes `owner`: a local bound once, at top level, to the entry's caller. */
function caller(main: string): string[] {
	const entry = part(main, "transfer_private_labels", "{") ?? ""
	const call = /\bpay_label ?\( ?([a-z_][a-z0-9_]*) ?,/.exec(entry)
	if (!call) return ["transfer_private_labels does not call pay_label with a local as owner"]
	const found: string[] = []
	const owner = call[1] as string
	const named = new RegExp(`\\b${owner}\\b`)
	if (named.test(part(main, "transfer_private_labels", "(") ?? "")) found.push(`${owner} is a parameter of transfer_private_labels`)
	// The binding and the call are the name's only uses: any other pattern or use could shadow or change it.
	const ownerUses = entry.match(new RegExp(`\\b${owner}\\b`, "g"))?.length ?? 0
	const bound = topLevel(entry).indexOf(`let ${owner} = self.msg_sender();`)
	if (ownerUses !== 2 || bound < 0 || bound > call.index)
		found.push(`${owner} is not bound once, immutably, to self.msg_sender() before the call`)
	if (new RegExp(`(^|[^.\\w])${owner} ?(=[^=]|[-+*/|&^]=)`).test(entry.replace(/\blet [^;]*;/g, ""))) found.push(`${owner} is reassigned`)
	return found
}

/** Each violation of the pin over `sources` (file → cleaned code), production files only. */
function violations(sources: Record<string, string>): string[] {
	const all = Object.entries(sources)
	const found = all.filter(([, c]) => BY_SELECTOR.test(c)).map(([file]) => `${file} builds a call from a selector`)
	const decl = all.filter(([, c]) => /\bfn pay_label ?\(/.test(c))
	if (decl.length !== 1) return [`pay_label is declared ${decl.length} times`]
	const [, main] = decl[0] as [string, string]
	found.push(...declaration(main))
	const uses = all.reduce((n, [, c]) => n + (c.match(/\bpay_label\b/g)?.length ?? 0), 0) - 1
	if (uses !== 1) found.push(`pay_label has ${uses} call sites, not 1`)
	return [...found, ...caller(main)]
}

/** A production source: not the `test` module, as a file or a directory. */
const production = (rel: string) => rel.endsWith(".nr") && !/^test(\.nr$|[\\/])/.test(rel)

function crate(): Record<string, string> {
	const out: Record<string, string> = {}
	for (const f of readdirSync(SRC, { recursive: true }) as string[]) {
		if (!production(relative(SRC, join(SRC, f)))) continue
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
		const unbound = "owner is not bound once, immutably, to self.msg_sender() before the call"
		expect(violations(mutate("let owner = self.msg_sender();", "let owner = to;"))).toEqual([unbound])
		// The call takes a parameter while the binding sits in a scope the call never sees.
		const param = {
			...real,
			"main.nr": main
				.replace("fn transfer_private_labels(", "fn transfer_private_labels(owner: AztecAddress, ")
				.replace("let owner = self.msg_sender();", "if false { let owner = self.msg_sender(); }"),
		}
		expect(violations(param)).toEqual(["owner is a parameter of transfer_private_labels", unbound])
		for (const shadow of ["let (owner, _) = (to, 0);", "let S { a: owner } = x;"])
			expect(violations(mutate("let owner = self.msg_sender();", `let owner = self.msg_sender(); ${shadow}`)), shadow).toEqual([
				unbound,
			])
		const late = main
			.replace("let owner = self.msg_sender();", "")
			.replace("assert(used != 0", "let owner = self.msg_sender(); assert(used != 0")
		expect(violations({ ...real, "main.nr": late })).toEqual([unbound])
		// The call passes the entry's caller first: swapped parameters would debit the recipient.
		expect(
			violations(
				mutate("fn pay_label(owner: AztecAddress, to: AztecAddress,", "fn pay_label(to: AztecAddress, owner: AztecAddress,"),
			),
		).toEqual(["pay_label's parameters changed"])
		expect(
			violations(
				mutate(
					"_checked_debit(owner, amount, label, path); self.storage.private_balances.at(to)",
					"_checked_debit(to, amount, label, path); self.storage.private_balances.at(to)",
				),
			),
		).toEqual(["pay_label's body changed"])
		const bySelector = (call: string) => violations({ ...real, "extra.nr": clean(`fn f() { ${call}; }`) })
		for (const call of [
			'self.context.call_private_function(self.address, FunctionSelector::from_signature("pay_label((Field),(Field),u128,Field,(Field))"), args)',
			"self.context.call_private_function_with_args_hash(self.address, FunctionSelector::from_field(0x2a), h, false)",
			"self.context.static_call_private_function(a, s, args)",
		])
			expect(bySelector(call), call).toEqual(["extra.nr builds a call from a selector"])
	})

	test("only the test module is left out", () => {
		expect(["main.nr", "test_helpers.nr", "test/mod.nr", "test.nr", "test\\labels.nr"].map(production)).toEqual([
			true,
			true,
			false,
			false,
			false,
		])
	})

	test("comments and strings neither hide nor fake a call", () => {
		expect(clean('a // pay_label(x,\n/* /* pay_label */ */ b "pay_label(" c')).toBe(
			`a b "x${Buffer.from("pay_label(").toString("hex")}" c`,
		)
	})
})
