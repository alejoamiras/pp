import { join } from "node:path"
import { describe, expect, test } from "vitest"
import { bodies, compact, sources } from "./noir-source"

// A function that makes a check that can fail in normal use (the registry reads, a label's proof, an
// address's validity) makes it before it writes a note or delivers a message: simulating a delivery asks
// the node for the sender's tags, and a check that fails afterwards has made that request for a
// transaction that will never exist. The rule is read from source, statement by statement. It does not see
// a validity kept in a variable and asserted later, a call through a selector (`pay-label.test.ts` bans
// those in the token) or a function passed by value; macros and renaming imports are refused outright.

const TOKEN = "labelled_token/src/main.nr"
const call = (names: string) => new RegExp(`\\b(${names})(::<[^()]*>)?\\(`, "g")
const CHECKS = [call("check_label|birth_intake_at_anchor"), /\.is_valid\(\)/g]
const WRITES = [
	call("add|add_own|sub|insert|deliver|deliver_to|do_private_message_delivery|push_note_hash|emit_private_log"),
	/\bPartialLabelledNote::new\(/g,
]
// Each slot of `transfer_private_labels` proves its label in its own nested `pay_label` call before that
// call writes, but the calls run in a loop, so a later slot's proof follows the earlier slots' writes.
// Proving every slot first would need new entry points, their own gate budgets and extra kernel
// iterations, so it is left as it is.
const KNOWN = [`${TOKEN}:transfer_private_labels: pay_label is not a top-level statement`]

type Fn = { path: string; name: string; body: string }

const at = (body: string, patterns: RegExp[]) => patterns.flatMap((p) => [...body.matchAll(p)].map((m) => m.index))
const calls = (body: string, names: Set<string>) => (names.size ? at(body, [call([...names].join("|"))]) : [])
const isProduction = (path: string) => !/(^|\/)src\/test(\.nr$|\/)/.test(path)

/** Names of which some function checks (or writes), directly or through a call; test helpers included. */
function closure(fns: Fn[], direct: RegExp[]): Set<string> {
	const names = new Set<string>()
	for (let grew = true; grew; ) {
		grew = false
		for (const f of fns)
			if (!names.has(f.name) && (at(f.body, direct).length > 0 || calls(f.body, names).length > 0)) {
				names.add(f.name)
				grew = true
			}
	}
	return names
}

/** The index of the `)` that closes the call whose name starts at `i`. */
function callEnd(body: string, i: number): number {
	let depth = 0
	for (let j = body.indexOf("(", i); j < body.length; j++) {
		if (body[j] === "(") depth++
		else if (body[j] === ")" && --depth === 0) return j
	}
	return body.length
}

/** Whether the call at `i` runs once, in order: outside every block, and not in a closure of its statement. */
function topLevel(body: string, i: number): boolean {
	let depth = 0
	for (let j = 0; j < i; j++) depth += body[j] === "{" ? 1 : body[j] === "}" ? -1 : 0
	const start = Math.max(body.lastIndexOf(";", i - 1), body.lastIndexOf("}", i - 1)) + 1
	return depth === 0 && !/\|[^|]*\|/.test(body.slice(start, i))
}

describe("a check comes before every write", () => {
	const all = sources(join(import.meta.dirname, "../../../contracts/bridge/aztec"))
	const fns = bodies(all).map((f) => ({ ...f, body: compact(f.body) }))
	const checkers = closure(fns, CHECKS)
	const writers = closure(fns, WRITES)
	const checking = fns.filter((f) => isProduction(f.path) && (at(f.body, CHECKS).length > 0 || calls(f.body, checkers).length > 0))

	/** Each place where a function checks other than as a top-level statement, or writes before a check ends. */
	function late(): string[] {
		return checking.flatMap((f) => {
			const where = `${f.path}:${f.name}`
			const checks = [...at(f.body, CHECKS), ...calls(f.body, checkers)]
			const writes = [...at(f.body, WRITES), ...calls(f.body, writers)]
			const nested = checks
				.filter((c) => !topLevel(f.body, c))
				.map((c) => `${where}: ${/^\.?(\w+)/.exec(f.body.slice(c))?.[1]} is not a top-level statement`)
			// A call that both checks and writes is ordered inside its own function.
			const early = writes.some((w) => checks.some((c) => c !== w && w < callEnd(f.body, c)))
			return [...nested, ...(early ? [`${where}: writes before a check ends`] : [])]
		})
	}

	test("in every contract function that checks, but for the one named", () => {
		expect(late()).toEqual(KNOWN)
	})

	test("and these are the token's functions that check", () => {
		expect(
			checking
				.filter((f) => f.path === TOKEN)
				.map((f) => f.name)
				.sort(),
		).toEqual([
			"_checked_debit",
			"assert_deliverable",
			"burn_checked_for_exit",
			"mint_from_bridge",
			"open_request",
			"pay_label",
			"pay_request",
			"shield",
			"transfer_private",
			"transfer_private_labels",
			"transfer_public",
			"unshield",
		])
	})

	test("with no macro and no renaming import that could hide a check or a write", () => {
		const production = [...all].filter(([path]) => isProduction(path))
		expect(
			production.filter(([path, code]) => path.startsWith("labelled_token/") && /\b(comptime|quote|unquote)\b/.test(code)),
		).toEqual([])
		expect(production.flatMap(([path, code]) => (/\buse [^;]*\bas\b/.test(code) ? [path] : []))).toEqual([])
	})
})
