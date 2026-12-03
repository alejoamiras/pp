import { join } from "node:path"
import { describe, expect, test } from "vitest"
import { bodies, compact, sources } from "./noir-source"

// A function that reads the registry and can fail on what it reads makes that check before it writes a
// note or delivers a message: simulating a delivery asks the node for the sender's tags, and a check that
// fails afterwards has already made that request for a transaction that will never exist.

const TOKEN = "labelled_token/src/main.nr"
// The registry checks: the label proof, and the birth intake read with the validity check of what it read.
const CHECKS = [/\bcheck_label\(/g, /\bbirth_intake_at_anchor\(/g, /\bassert\(intake\.is_valid\(\)/g]
// What writes a note or delivers a message.
const WRITES = [/\.(add|add_own|sub|insert|deliver|deliver_to)\(/g, /\bdo_private_message_delivery\(/g, /\bPartialLabelledNote::new\(/g]
// Each slot of `transfer_private_labels` checks its label in its own nested call before that call writes,
// but a later slot's check runs after the earlier slots' writes: the slots already use every call the
// function may make, so the labels cannot be checked in a pass of their own.
const KNOWN = [`${TOKEN}:transfer_private_labels`]

type Fn = { path: string; name: string; body: string }

const at = (body: string, patterns: RegExp[]) => patterns.flatMap((p) => [...body.matchAll(p)].map((m) => m.index))
const calls = (body: string, names: Set<string>) =>
	names.size ? at(body, [new RegExp(`(?<![\\w])(${[...names].join("|")})\\(`, "g")]) : []

/** Names whose functions check (any of them) or write (all of them), directly or through a call. */
function closure(fns: Fn[], direct: RegExp[], every: boolean): Set<string> {
	const names = new Set<string>()
	for (let grew = true; grew; ) {
		grew = false
		for (const name of new Set(fns.map((f) => f.name))) {
			if (names.has(name)) continue
			const own = fns.filter((f) => f.name === name)
			const reaches = (f: Fn) => at(f.body, direct).length > 0 || calls(f.body, names).length > 0
			if (every ? own.every(reaches) : own.some(reaches)) {
				names.add(name)
				grew = true
			}
		}
	}
	return names
}

/** Spans of `for` and `while` bodies in compacted code. */
function loops(body: string): [number, number][] {
	return [...body.matchAll(/\b(for|while)\b[^{]*\{/g)].map((m) => {
		let depth = 0
		for (let j = m.index + m[0].length - 1; j < body.length; j++) {
			if (body[j] === "{") depth++
			else if (body[j] === "}" && --depth === 0) return [m.index, j] as [number, number]
		}
		return [m.index, body.length] as [number, number]
	})
}

describe("a registry check comes before every write", () => {
	const all = sources(join(import.meta.dirname, "../../../contracts/bridge/aztec"))
	const fns = bodies(all).map((f) => ({ ...f, body: compact(f.body) }))
	const checkers = closure(fns, CHECKS, false)
	const writers = closure(fns, WRITES, true)
	// Contract code only: a test module's helpers run in the test runner, never in a wallet.
	const checking = fns.filter(
		(f) => !/(^|\/)src\/test(\.nr$|\/)/.test(f.path) && (at(f.body, CHECKS).length > 0 || calls(f.body, checkers).length > 0),
	)

	/** `path:fn` for each function that writes before one of its checks, or checks and writes in one call in a loop. */
	function late(): string[] {
		return checking.flatMap((f) => {
			const checks = [...at(f.body, CHECKS), ...calls(f.body, checkers)]
			const writes = [...at(f.body, WRITES), ...calls(f.body, writers)]
			const inLoop = (i: number) => loops(f.body).some(([a, b]) => a < i && i < b)
			const bad = writes.some((w) => checks.some((c) => w < c)) || checks.some((c) => writes.includes(c) && inLoop(c))
			return bad ? [`${f.path}:${f.name}`] : []
		})
	}

	test("in every function that checks, except the one named", () => {
		expect(late()).toEqual(KNOWN)
	})

	test("and these are the functions that check", () => {
		expect(checking.filter((f) => f.path === TOKEN).map((f) => f.name)).toEqual([
			"burn_checked_for_exit",
			"transfer_private",
			"transfer_private_labels",
			"pay_label",
			"unshield",
			"shield",
			"open_request",
			"pay_request",
			"_checked_debit",
		])
	})
})
