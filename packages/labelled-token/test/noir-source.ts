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
