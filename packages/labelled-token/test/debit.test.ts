import { join } from "node:path"
import { describe, expect, test } from "vitest"
import { functions, sources, uses } from "./noir-source"

// A private debit nullifies notes and must give the excess back to their owner under the same label.
// One method does all of it, nothing else that runs in a proof can reach a note set or nullify a note,
// and every step of that method is pinned here, so no caller can pair a spend with the wrong credit or
// skip the balance check.

const SET = "labelled_token/src/balance_set.nr"
const literal = (s: string) => `"x${Buffer.from(s, "utf8").toString("hex")}"`

// Every aztec-nr name that reads notes for spending, nullifies a note, or builds another state variable
// over the balances' slot.
const NOTE_PRIMITIVES = [
	"destroy_note",
	"destroy_note_unsafe",
	"get_note",
	"get_notes",
	"push_nullifier_for_note_hash",
	"PrivateMutable",
	"SinglePrivateMutable",
	"storage_no_init",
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
		signature: "fn try_sub(self, label: Field, amount: u128) -> u128",
		body: "let options = NoteGetterOptions::with_preprocessor(preprocess_min_sum, amount) .select(LabelledNote::properties().label, Comparator.EQ, label) .sort(LabelledNote::properties().value, SortOrder.DESC) .set_limit(MAX_NOTES); let notes = self.set.pop_notes(options); let mut total = 0 as u128; for i in 0..options.limit { if i < notes.len() { total += notes.get_unchecked(i).value; } } total",
	},
}

describe("private debit", () => {
	const all = sources(join(import.meta.dirname, "../../../contracts/bridge/aztec"))
	const set = all.get(SET) ?? ""
	const fns = functions(set)
	/** `name`'s qualifiers and signature, and its body, as one function of `balance_set.nr`. */
	const one = (name: string) => {
		const found = fns.filter((f) => f.name === name)
		expect(found, name).toHaveLength(1)
		const f = found[0] as (typeof found)[number]
		const signature = set.slice(set.lastIndexOf(`fn ${name}`, f.open), f.open).trim()
		return { signature: `${f.head.trim()} ${signature}`.trim(), body: set.slice(f.open + 1, f.close).trim() }
	}

	test("only balance_set.nr reaches a note set, and only try_sub takes notes out of one", () => {
		expect(uses(all, "pop_notes")).toEqual([`${SET}:try_sub`])
		expect(uses(all, "PrivateSet")).toEqual([`${SET}:`, `${SET}:new`])
		expect(NOTE_PRIMITIVES.flatMap((p) => uses(all, p))).toEqual([])
		// The set never leaves the module: every use of it is one of these three calls.
		expect(set.match(/\bself\.set\b(?!\.(insert|pop_notes|view_notes)\()/g)).toBeNull()
		expect(set.match(/pub struct LabelledBalanceSet<Context> \{[^}]*\}/)?.[0]).toBe(
			"pub struct LabelledBalanceSet<Context> { set: PrivateSet<LabelledNote, Context>, owner: AztecAddress, }",
		)
	})

	test("is LabelledBalanceSet::sub: try_sub, the balance check, then the excess to the owner under the label", () => {
		const sub = one("sub")
		expect(sub.signature).toBe("pub fn sub(self, label: Field, amount: u128)")
		const steps = `^let (\\w+) = self\\.try_sub\\(label, amount\\); assert\\(\\1 >= amount, ${literal("Balance too low")}\\); self\\.add_own\\(label, \\1 - amount\\);$`
		expect(sub.body).toMatch(new RegExp(steps))
		for (const [name, pinned] of Object.entries(PINNED)) expect(one(name), name).toEqual(pinned)
	})
})
