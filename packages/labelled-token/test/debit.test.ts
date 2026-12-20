import { join } from "node:path"
import { describe, expect, test } from "vitest"
import { clean, compact, functions, literal, sources, uses } from "./noir-source"

// A private debit nullifies notes and must give the excess back to their owner under the same label.
// `LabelledBalanceSet::sub`, and `sub_pair` for two parts, do both, and every step of each is pinned here.
// Only `balance_set.nr` and `public_notes.nr` build or empty a note set, each over its own note type, so a protected
// debit never selects a public note. Production code names none of the aztec-nr note calls listed below, and the
// token pushes no raw nullifier but its four, so no debit skips the balance check or sends the change elsewhere.
// Credits, who is paid and how much, are not pinned here.

const SET = "labelled_token/src/balance_set.nr"
const TOKEN = "labelled_token/src/main.nr"
const VIEWS = "labelled_token/src/test/views.nr"
const OUTPUTS = "labelled_token/src/outputs.nr"
const PUBLIC = "labelled_token/src/public_notes.nr"
const PUBLIC_TEST = "labelled_token/src/test/public_notes.nr"

// `insert_output`'s body, which `add` and `add_own` write through.
const INSERT_OUTPUT = `
    let randomness = unsafe { next_output_randomness(context.this_address()) };
    assert(randomness != 0, ${literal("zero randomness")});
    let counter = context.get_side_effect_counter();
    let note_hash = note.compute_note_hash(owner, storage_slot, randomness);
    notify_created_note(owner, storage_slot, randomness, LabelledNote::get_id(), note.pack(), note_hash, counter);
    unsafe {
        emit_offchain_effect(
            OutputEffect { id: OUTPUT_EFFECT_ID, owner, storage_slot, randomness, label: note.label, value: note.value },
        );
    }
    context.push_note_hash(note_hash);
    do_private_message_delivery(
        context,
        || encode_private_note_message_with_msg_type_id(OUTPUT_MSG_TYPE_ID, note, owner, storage_slot, randomness),
        Option::some(counter),
        owner,
        delivery,
    );`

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
	"partial.validity(key_hash, intake, eph_pk.x)",
	"partial.completion_nullifier()",
	"request_ephemeral_nullifier(eph_x)",
]

// The steps a debit is made of, by signature and body as `clean` flattens them.
const PINNED: Record<string, { signature: string; body: string }> = {
	new: {
		signature: "fn new(context: Context, storage_slot: Field, owner: AztecAddress) -> Self",
		body: "Self { set: PrivateSet::new(context, storage_slot, owner), owner }",
	},
	add_own: {
		signature: "pub fn add_own(self, label: Field, amount: u128)",
		body: "if amount != 0 { let note = LabelledNote { label, value: amount }; insert_output(self.set.context, self.owner, self.set.storage_slot, note, self_delivery(self.owner)); }",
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

	test("only balance_set.nr and public_notes.nr reach a note set, and only their subs take notes out of one", () => {
		expect(uses(all, "pop_notes")).toEqual([`${SET}:try_sub`, `${PUBLIC}:sub`])
		expect(compact(all.get(PUBLIC) ?? "").match(/pub struct PublicNoteSet<Context>\{[^}]*\}/)?.[0]).toBe(
			"pub struct PublicNoteSet<Context>{set:PrivateSet<PublicLabelledNote,Context>,owner:AztecAddress}",
		)
		expect(uses(all, "try_sub").sort()).toEqual([`${SET}:`, `${SET}:sub`, `${SET}:sub_pair`, `${SET}:sub_pair`])
		// The two test helpers that write notes straight into a set, each private to its test module.
		expect(uses(all, "PrivateSet").sort()).toEqual([
			`${SET}:`,
			`${SET}:new`,
			`${PUBLIC}:`,
			`${PUBLIC}:new`,
			`${PUBLIC_TEST}:write_notes`,
			`${VIEWS}:credit_labels`,
		])
		for (const [file, name] of [
			[VIEWS, "credit_labels"],
			[PUBLIC_TEST, "write_notes"],
		] as const)
			expect(
				functions(all.get(file) ?? "")
					.find((f) => f.name === name)
					?.head.trim(),
				name,
			).toBe("unconstrained")
		expect(NOTE_PRIMITIVES.flatMap((p) => uses(all, p))).toEqual([])
		const s = compact(set)
		// The set never leaves the module: every use of the field is one of these three calls on `self` or a read
		// of its context or slot, and the word appears otherwise only where the struct declares it and `new` builds it.
		const calls =
			(s.match(/\bself\.set\.(insert|pop_notes|view_notes)(::<[^()]*>)?\(/g)?.length ?? 0) +
			(s.match(/\bself\.set\.(context|storage_slot)\b(?!\s*[.(])/g)?.length ?? 0)
		expect(s.match(/\.set\b/g)?.length).toBe(calls)
		expect(s.match(/(?<!\.)\bset\b/g)).toEqual(["set", "set"])
		expect(s.match(/pub struct LabelledBalanceSet<Context>\{[^}]*\}/)?.[0]).toBe(
			"pub struct LabelledBalanceSet<Context>{set:PrivateSet<LabelledNote,Context>,owner:AztecAddress}",
		)
		expect(s).toContain("Self{set:PrivateSet::new(context,storage_slot,owner),owner}")
	})

	test("no other code pushes a raw nullifier", () => {
		const token = compact(all.get(TOKEN) ?? "")
		// The test stub's one push gives a test transaction a nullifier its S1 can require; the stub deploys nowhere.
		const others = uses(all, "push_nullifier_unsafe").filter((u) => u !== "bridge_stub/src/main.nr:mint_with_validity")
		expect(others).toHaveLength(RAW_NULLIFIERS.length)
		const pushed = [...token.matchAll(/\bself\.context\.push_nullifier_unsafe\((.*?)\);/g)].map((m) => m[1])
		expect(pushed).toEqual(RAW_NULLIFIERS.map(compact))
	})

	test("is LabelledBalanceSet::sub: try_sub, the balance check, then the excess to the owner under the label", () => {
		const sub = one("sub")
		expect(sub.signature).toBe("pub fn sub(self,label:Field,amount:u128)")
		// The total may take any name but a parameter's, which it would shadow.
		const steps = new RegExp(
			`^let\\(((?!(?:self|label|amount)\\b)\\w+),_\\)=self\\.try_sub\\(label,amount\\);assert\\(\\1>=amount,${literal("Balance too low")}\\);self\\.add_own\\(label,\\1-amount\\);$`,
		)
		expect(sub.body).toMatch(steps)
		expect(sub.body.replaceAll("taken", "amount")).not.toMatch(steps)
		for (const [name, pinned] of Object.entries(PINNED))
			expect(one(name), name).toEqual({ signature: compact(pinned.signature), body: compact(pinned.body) })
	})

	test("and a protected output writes the note it was given to the owner and slot it was given", () => {
		const outputs = all.get(OUTPUTS) ?? ""
		const found = functions(outputs).filter((f) => f.name === "insert_output")
		expect(found).toHaveLength(1)
		const f = found[0] as (typeof found)[number]
		const signature = outputs.slice(outputs.lastIndexOf("fn insert_output", f.open), f.open)
		expect(compact(`${f.head} ${signature}`.trim())).toBe(
			compact(
				"pub fn insert_output<D>(context: &mut PrivateContext, owner: AztecAddress, storage_slot: Field, note: LabelledNote, delivery: D) where D: MessageDeliveryBuilder,",
			),
		)
		expect(compact(outputs.slice(f.open + 1, f.close))).toBe(compact(INSERT_OUTPUT))
	})

	test("and sub_pair is sub for two parts: both covered and checked before either change", () => {
		const pair = one("sub_pair")
		expect(pair.signature).toBe("pub fn sub_pair(self,labels:[Field;2],amounts:[u128;2],spare:u32)")
		// Fixed names: a free name could shadow `spare` or another part's binding and still match.
		const steps = [
			"let(taken0,notes0)=self.try_sub(labels[0],amounts[0]);",
			"let(taken1,notes1)=self.try_sub(labels[1],amounts[1]);",
			`assert(taken0>=amounts[0],${literal("Balance too low")});`,
			`assert(taken1>=amounts[1],${literal("Balance too low")});`,
			`assert(notes0+notes1+spare<=MAX_NULLIFIERS_PER_CALL,${literal("too many notes")});`,
			"self.add_own(labels[0],taken0-amounts[0]);",
			"self.add_own(labels[1],taken1-amounts[1]);",
		]
		expect(pair.body).toBe(steps.join(""))
	})

	test("the reader finds a body past an array type in the signature, and only a body", () => {
		const code = clean("fn f(a: [u8; 2]) -> [Field; 2] where T: Eq { [0, 0] } fn g(x: Field) -> Field;")
		expect(functions(code).map((f) => [f.name, code.slice(f.open, f.close + 1)])).toEqual([["f", "{ [0, 0] }"]])
	})
})
