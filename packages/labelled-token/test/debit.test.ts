import { join } from "node:path"
import { describe, expect, test } from "vitest"
import { clean, compact, functions, literal, sources, uses } from "./noir-source"

// A private debit nullifies notes and must give the excess back to their owner under the same label.
// `LabelledBalanceSet::sub`, and `sub_pair` for two parts, do both, and every step of each is pinned here.
// Only `balance_set.nr` builds or empties a note set, production code names none of the aztec-nr note calls
// listed below, and the token pushes no raw nullifier but its four, so no debit skips the balance check or
// sends the change elsewhere.
// Credits, who is paid and how much, are not pinned here.

const SET = "labelled_token/src/balance_set.nr"
const TOKEN = "labelled_token/src/main.nr"
const VIEWS = "labelled_token/src/test/views.nr"

// Every aztec-nr name that reads a note for spending, proves one exists, nullifies one or a raw value, or
// builds another state variable over the balances' slot.
const NOTE_PRIMITIVES = [
	"assert_note_existed_by",
	"assert_note_exists",
	"compute_confirmed_note_hash_for_nullification",
	"compute_note_existence_request",
	"ConfirmedNote",
	"destroy_note",
	"emit_nullifier",
	"get_note",
	"get_notes",
	"NoteExistenceRequest",
	"PrivateMutable",
	"push_nullifier_for_note_hash",
	"remove",
	"SinglePrivateMutable",
	"storage_no_init",
	"view_note",
]

// The token's only raw nullifiers, each a `pp_hash` derivation under its own domain separator.
const RAW_NULLIFIERS = [
	"birth_nullifier(payer, secret)",
	"request_nullifier(secret)",
	"partial.validity(key_hash, intake)",
	"partial.completion_nullifier()",
]

// The steps a debit is made of, by signature and body as `clean` flattens them.
const PINNED: Record<string, { signature: string; body: string }> = {
	new: {
		signature: "fn new(context: Context, storage_slot: Field, owner: AztecAddress) -> Self",
		body: "Self { set: PrivateSet::new(context, storage_slot, owner), owner }",
	},
	add_own: {
		signature: "pub fn add_own(self, label: Field, amount: u128)",
		body: "if amount != 0 { self.set.insert(LabelledNote { label, value: amount }).deliver(self_delivery(self.owner)); }",
	},
	try_sub: {
		signature: "fn try_sub(self, label: Field, amount: u128) -> (u128, u32)",
		body: "let options = NoteGetterOptions::with_preprocessor(preprocess_min_sum, amount) .select(LabelledNote::properties().label, Comparator.EQ, label) .sort(LabelledNote::properties().value, SortOrder.DESC) .set_limit(MAX_NOTES); let notes = self.set.pop_notes(options); let mut total = 0 as u128; for i in 0..options.limit { if i < notes.len() { total += notes.get_unchecked(i).value; } } (total, notes.len())",
	},
}

describe("private debit", () => {
	const all = sources(join(import.meta.dirname, "../../../contracts/bridge/aztec"))
	const set = all.get(SET) ?? ""
	const fns = functions(set)
	/** `name`'s qualifiers and signature, and its body, as one function of `balance_set.nr`, compacted. */
	const one = (name: string) => {
		const found = fns.filter((f) => f.name === name)
		expect(found, name).toHaveLength(1)
		const f = found[0] as (typeof found)[number]
		const signature = set.slice(set.lastIndexOf(`fn ${name}`, f.open), f.open)
		return { signature: compact(`${f.head} ${signature}`.trim()), body: compact(set.slice(f.open + 1, f.close)) }
	}

	test("only balance_set.nr reaches a note set, and only sub and sub_pair take notes out of one", () => {
		expect(uses(all, "pop_notes")).toEqual([`${SET}:try_sub`])
		expect(uses(all, "try_sub").sort()).toEqual([`${SET}:`, `${SET}:sub`, `${SET}:sub_pair`, `${SET}:sub_pair`])
		// The one test helper that writes notes straight into a set, private to its test module.
		expect(uses(all, "PrivateSet").sort()).toEqual([`${SET}:`, `${SET}:new`, `${VIEWS}:credit_labels`])
		expect(
			functions(all.get(VIEWS) ?? "")
				.find((f) => f.name === "credit_labels")
				?.head.trim(),
		).toBe("unconstrained")
		expect(NOTE_PRIMITIVES.flatMap((p) => uses(all, p))).toEqual([])
		const s = compact(set)
		// The set never leaves the module: every use of the field is one of these three calls on `self`, and
		// the word appears otherwise only where the struct declares it and `new` builds it.
		const calls = s.match(/\bself\.set\.(insert|pop_notes|view_notes)(::<[^()]*>)?\(/g)?.length
		expect(s.match(/\.set\b/g)?.length).toBe(calls)
		expect(s.match(/(?<!\.)\bset\b/g)).toEqual(["set", "set"])
		expect(s.match(/pub struct LabelledBalanceSet<Context>\{[^}]*\}/)?.[0]).toBe(
			"pub struct LabelledBalanceSet<Context>{set:PrivateSet<LabelledNote,Context>,owner:AztecAddress}",
		)
		expect(s).toContain("Self{set:PrivateSet::new(context,storage_slot,owner),owner}")
	})

	test("no other code pushes a raw nullifier", () => {
		const token = compact(all.get(TOKEN) ?? "")
		expect(uses(all, "push_nullifier_unsafe")).toHaveLength(RAW_NULLIFIERS.length)
		const pushed = [...token.matchAll(/\bself\.context\.push_nullifier_unsafe\((.*?)\);/g)].map((m) => m[1])
		expect(pushed).toEqual(RAW_NULLIFIERS.map(compact))
	})

	test("is LabelledBalanceSet::sub: try_sub, the balance check, then the excess to the owner under the label", () => {
		const sub = one("sub")
		expect(sub.signature).toBe("pub fn sub(self,label:Field,amount:u128)")
		const steps = `^let\\((\\w+),_\\)=self\\.try_sub\\(label,amount\\);assert\\(\\1>=amount,${literal("Balance too low")}\\);self\\.add_own\\(label,\\1-amount\\);$`
		expect(sub.body).toMatch(new RegExp(steps))
		for (const [name, pinned] of Object.entries(PINNED))
			expect(one(name), name).toEqual({ signature: compact(pinned.signature), body: compact(pinned.body) })
	})

	test("and sub_pair is sub for two parts: both covered and checked before either change", () => {
		const pair = one("sub_pair")
		expect(pair.signature).toBe("pub fn sub_pair(self,labels:[Field;2],amounts:[u128;2],spare:u32)")
		const take = (i: number, names: string) => `let\\(${names}\\)=self\\.try_sub\\(labels\\[${i}\\],amounts\\[${i}\\]\\);`
		const check = (i: number, ref: string) => `assert\\(${ref}>=amounts\\[${i}\\],${literal("Balance too low")}\\);`
		const change = (i: number, ref: string) => `self\\.add_own\\(labels\\[${i}\\],${ref}-amounts\\[${i}\\]\\);`
		const fits = `assert\\(\\2\\+\\4\\+spare<=MAX_NULLIFIERS_PER_CALL,${literal("too many notes")}\\);`
		// Each name must differ from the ones before it, or a check would read another part's notes.
		const names0 = "(\\w+),(?!\\1\\b)(\\w+)"
		const names1 = "(?!(?:\\1|\\2)\\b)(\\w+),(?!(?:\\1|\\2|\\3)\\b)(\\w+)"
		const steps = `^${take(0, names0)}${take(1, names1)}${check(0, "\\1")}${check(1, "\\3")}${fits}${change(0, "\\1")}${change(1, "\\3")}$`
		expect(pair.body).toMatch(new RegExp(steps))
	})

	test("the reader finds a body past an array type in the signature, and only a body", () => {
		const code = clean("fn f(a: [u8; 2]) -> [Field; 2] where T: Eq { [0, 0] } fn g(x: Field) -> Field;")
		expect(functions(code).map((f) => [f.name, code.slice(f.open, f.close + 1)])).toEqual([["f", "{ [0, 0] }"]])
	})
})
