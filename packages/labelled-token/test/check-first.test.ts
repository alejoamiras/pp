import { join } from "node:path"
import { describe, expect, test } from "vitest"
import { bodies, compact, functions, literal, sources } from "./noir-source"

// A contract function makes every check that can fail (an assert, a storage or registry read, a label's
// proof, an address's validity, a nullifier's existence, a consumed L1-to-L2 message, or a call to a
// function that makes one) before it writes a note or delivers a message: simulating a delivery asks the
// node for the sender's tags, and a check that fails afterwards has made that request for a transaction
// that will never exist. The rule is read from source, statement by statement; a check in a branch, loop
// or closure of a function that writes is refused, since it may run after a write or not at all. Public
// functions are left out: they run after every private write, and a private function's call of one is an
// enqueue. The rule does not see a call through a selector (`pay-label.test.ts` bans those in the token),
// a function passed by value, a writer named `new` other than `PartialLabelledNote::new`, or checked
// arithmetic, whose one site that can overflow is pinned below. aztec-nr's own checks inside a delivery (a
// reused handshake, the tag sequence's predecessor, the call's nullifier limit) run after its tag lookup,
// out of the contract's reach; the pair's note count is checked before its first write for that limit.
// Macros, renaming imports and production code that reaches into a `test` module are refused outright.

const TOKEN = "labelled_token/src/main.nr"
const HUB = "token_bridge_hub/src/main.nr"
/** Calls of `names`, turbofish included; group 1 is the name. */
const call = (names: string) => new RegExp(`\\b(${names})(::<[^{}]*?>)?\\(`, "g")
const CHECKS = [
	call(
		"assert|assert_eq|check_label|birth_intake_at_anchor|is_valid|to_address_point|consume_l1_to_l2_message|public_storage_historical_read|historical_public_storage_read|assert_nullifier_exists|read",
	),
]
const WRITES = [
	call(
		"add|add_own|sub|insert|deliver|deliver_to|deliver_offchain_message|do_private_message_delivery|create_note|push_note_hash|emit_private_log_unsafe|emit_raw_note_log_unsafe|emit_event_in_private|emit_contract_class_log",
	),
	/\bPartialLabelledNote::new\(/g,
]
// Constructors share one name; the one that delivers is matched by its path above.
const NOT_WRITERS = new Set(["new"])
// `transfer_private_labels` pays each slot in its own nested `pay_label` call, which checks before it
// writes, but the calls run in a loop, so a later slot's checks follow the earlier slots' writes, as does
// the closing `used != 0` assert (which fails only when nothing was written). Proving every slot first would
// need new entry points, their own gate budgets and extra kernel iterations, so it is left as it is.
const KNOWN = [
	`${TOKEN}:transfer_private_labels: pay_label is not a top-level statement`,
	`${TOKEN}:transfer_private_labels: writes pay_label before assert(used!=0,${literal("zero amount")})`,
]
// `insert_output`'s two seed checks read only the transaction's own capsule: they fail on a client that left the seed
// out or zeroed it, at its first seeded output, never on chain state, and the randomness check fails only on a zero
// hash. Each is set aside by its exact text, so any other check there still counts.
const OUTPUTS = "labelled_token/src/outputs.nr"
const CLIENT_INPUT_CHECKS = ["next_output_randomness(context.this_address())", `assert(randomness!=0,${literal("zero randomness")})`]
// Their compile-time code computes function selectors and nothing else.
const MACRO_CRATES = ["bridge_stub/src/main.nr", "register_hash/src/lib.nr"]

type Fn = { path: string; name: string; head: string; body: string }
type Hit = { at: number; open: number; name: string }

const isProduction = (path: string) => !/(^|\/)src\/test(\.nr$|\/)/.test(path)
/** Each match of `patterns` in `body`, with where its argument list opens. */
const hits = (body: string, patterns: RegExp[]): Hit[] =>
	patterns.flatMap((p) => [...body.matchAll(p)].map((m) => ({ at: m.index, open: m.index + m[0].length - 1, name: m[1] ?? m[0] })))
const calls = (body: string, names: Set<string>): Hit[] => (names.size ? hits(body, [call([...names].join("|"))]) : [])

/** Names of which some function makes a direct hit or calls such a name; test helpers included. */
function closure(fns: Fn[], direct: RegExp[], except = new Set<string>()): Set<string> {
	const names = new Set<string>()
	for (let grew = true; grew; ) {
		grew = false
		for (const f of fns)
			if (!names.has(f.name) && !except.has(f.name) && (hits(f.body, direct).length > 0 || calls(f.body, names).length > 0)) {
				names.add(f.name)
				grew = true
			}
	}
	return names
}

/** The `)` that closes the argument list opening at `open`. */
function close(body: string, open: number): number {
	let depth = 0
	for (let j = open; j < body.length; j++) {
		if (body[j] === "(") depth++
		else if (body[j] === ")" && --depth === 0) return j
	}
	return body.length
}

/** Where the statement holding `i` starts: after the last `;` or `{` that encloses it at its own depth. */
function statementStart(body: string, i: number): number {
	let depth = 0
	for (let j = i - 1; j >= 0; j--) {
		const c = body[j] as string
		if (depth === 0 && (c === ";" || c === "{")) return j + 1
		if (")]}".includes(c)) depth++
		else if ("([{".includes(c) && depth > 0) depth--
	}
	return 0
}

/** Whether the hit at `i` runs once, in order: outside every block, and not in a closure of its statement. */
function topLevel(body: string, i: number): boolean {
	let depth = 0
	for (let j = 0; j < i; j++) depth += body[j] === "{" ? 1 : body[j] === "}" ? -1 : 0
	return depth === 0 && !/(^|[=(,[:]|=>|\breturn)\|[^|]*\|/.test(body.slice(statementStart(body, i), i))
}

describe("every check comes before the first write", () => {
	const all = sources(join(import.meta.dirname, "../../../contracts/bridge/aztec"))
	const fns = bodies(all)
		.filter((f) => !f.head.includes(`(${literal("public")})]`))
		.map((f) => ({ ...f, body: compact(f.body) }))
		.map((f) =>
			f.path === OUTPUTS && f.name === "insert_output"
				? { ...f, body: CLIENT_INPUT_CHECKS.reduce((b, t) => b.replace(t, ""), f.body) }
				: f,
		)
	const checkers = closure(fns, CHECKS)
	const writers = closure(fns, WRITES, NOT_WRITERS)
	const contract = fns.filter((f) => isProduction(f.path))

	/** Each place where a function that writes checks in a block or closure, or writes before a check ends. */
	function late(): string[] {
		return contract.flatMap((f) => {
			const where = `${f.path}:${f.name}`
			const checks = [...hits(f.body, CHECKS), ...calls(f.body, checkers)]
			const writes = [...hits(f.body, WRITES), ...calls(f.body, writers)]
			if (writes.length === 0) return []
			const nested = checks.filter((c) => !topLevel(f.body, c.at)).map((c) => `${where}: ${c.name} is not a top-level statement`)
			// A call that both checks and writes is judged in its own function; a check in a write's arguments runs first.
			const early = writes.flatMap((w) =>
				checks
					.filter((c) => c.at !== w.at && w.at < close(f.body, c.open) && !(w.open < c.at && c.at < close(f.body, w.open)))
					.map((c) => `${where}: writes ${w.name} before ${f.body.slice(c.at, close(f.body, c.open) + 1)}`),
			)
			return [...new Set([...nested, ...early])]
		})
	}

	test("in every contract function that writes, but for the ones named", () => {
		expect(late()).toEqual(KNOWN)
	})

	test("and the token's functions that write after a check are these", () => {
		const writes = (f: Fn) => hits(f.body, WRITES).length > 0 || calls(f.body, writers).length > 0
		const checks = (f: Fn) => hits(f.body, CHECKS).length > 0 || calls(f.body, checkers).length > 0
		expect(
			contract
				.filter((f) => f.path === TOKEN && writes(f) && checks(f))
				.map((f) => f.name)
				.sort(),
		).toEqual([
			"_checked_debit",
			"_checked_debit_pair",
			"burn_checked_for_exit",
			"burn_checked_pair",
			"burn_for_exit",
			"emit_validity",
			"mint_from_bridge",
			"open_request",
			"pay_label",
			"shield",
			"transfer_private",
			"transfer_private_labels",
			"transfer_private_pair",
			"unshield",
			"unshield_pair",
			"unshield_public_notes",
		])
	})

	// The exemption holds only while the seed read stays this: the capsule, its two checks, the shared index.
	test("and the seed checks it sets aside are insert_output's own, and read only the transaction's capsule", () => {
		const outputs = all.get(OUTPUTS) ?? ""
		const insert = functions(outputs).find((f) => f.name === "insert_output")
		const body = compact(insert ? outputs.slice(insert.open + 1, insert.close) : "")
		for (const t of CLIENT_INPUT_CHECKS) expect(body.split(t).length - 1, t).toBe(1)
		const read = functions(outputs).filter((f) => f.name === "next_output_randomness")
		expect(read).toHaveLength(1)
		const f = read[0] as (typeof read)[number]
		expect(compact(outputs.slice(f.open + 1, f.close))).toBe(
			compact(`let seed: Option<Field> = capsules::load(token, OUTPUT_SEED_CAPSULE, AztecAddress::zero());
				assert(seed.is_some(), ${literal("no output seed")});
				let seed = seed.unwrap();
				assert(seed != 0, ${literal("zero output seed")});
				let index = TransientValue::at(OUTPUT_INDEX_SLOT);
				let k: Field = index.read().unwrap_or(0);
				index.store(k + 1);
				poseidon2_hash_with_separator([seed, k], DOM_SEP__PP_OUTPUT_RANDOMNESS)`),
		)
	})

	// Checked arithmetic is no call, so the rule cannot see it: the two pair sums that can overflow are pinned
	// here, each bound once, unconditionally, before the debit, and passed on as that binding.
	test.each([
		[TOKEN, "unshield_pair", "sum", "_checked_debit_pair(", "finish_unshield(owner,sum,anchored_root)"],
		[HUB, "exit_private_pair", "amount", "burn_checked_pair(", "_exit_ticket(token,payee,amount)"],
	])("and %s's %s sums its parts before its debit", (path, name, binding, debit, use) => {
		const body = contract.find((f) => f.path === path && f.name === name)?.body ?? ""
		const sum = body.indexOf(`let ${binding}=parts[0].amount+parts[1].amount;`)
		expect(body.split(`let ${binding}`).length).toBe(2)
		expect(sum).toBeGreaterThan(-1)
		expect(topLevel(body, sum)).toBe(true)
		expect(sum).toBeLessThan(body.indexOf(debit))
		expect(body).toContain(use)
	})

	// The send pair's two deliveries each push one nullifier in its call after the debit; the others push none.
	test("and each pair reserves the nullifiers it pushes after its debit", () => {
		const debit = (name: string) =>
			contract.find((f) => f.path === TOKEN && f.name === name)?.body.match(/_checked_debit_pair\([^;]*\)/g)
		expect(debit("transfer_private_pair")).toEqual(["_checked_debit_pair(self.msg_sender(),parts,2)"])
		expect(debit("unshield_pair")).toEqual(["_checked_debit_pair(owner,parts,0)"])
		expect(debit("burn_checked_pair")).toEqual(["_checked_debit_pair(from,parts,0)"])
	})

	test("with no macro, renaming import or reach into a test module that could hide a check or a write", () => {
		const production = [...all].filter(([path]) => isProduction(path))
		const found = (re: RegExp, except: string[] = []) =>
			production.filter(([p, c]) => re.test(c) && !except.includes(p)).map(([p]) => p)
		expect(found(/\b(comptime|quote|unquote)\b/, MACRO_CRATES)).toEqual([])
		expect(found(/\buse [^;]*\bas\b/)).toEqual([])
		expect(found(/\btest::/)).toEqual([])
	})
})
