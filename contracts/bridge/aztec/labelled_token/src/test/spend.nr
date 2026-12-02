use crate::{
    balance_set::{LabelledBalanceSet, MAX_NOTES, preprocess_min_sum},
    LabelledToken,
    note::LabelledNote,
    test::utils::{balance, K, L, mint, setup},
};
use aztec::{
    context::PrivateContext,
    note::{note_getter_options::{NoteGetterOptions, SortOrder}, note_interface::NoteProperties},
    protocol::{address::AztecAddress, traits::Serialize},
    state_vars::{OwnedStateVariable, PrivateSet},
    utils::comparison::Comparator,
};
use std::test::OracleMock;

/// The spend through aztec-nr's own `PrivateSet::pop_notes`, with the select, sort, limit and
/// preprocessor `try_sub` replaces.
unconstrained fn pop_notes_spend(
    context: &mut PrivateContext,
    slot: Field,
    owner: AztecAddress,
    label: Field,
    amount: u128,
) -> u128 {
    let options = NoteGetterOptions::with_preprocessor(preprocess_min_sum, amount)
        .select(LabelledNote::properties().label, Comparator.EQ, label)
        .sort(LabelledNote::properties().value, SortOrder.DESC)
        .set_limit(MAX_NOTES);
    let set: PrivateSet<LabelledNote, &mut PrivateContext> = OwnedStateVariable::new(context, slot, owner);
    let notes = set.pop_notes(options);
    let mut total = 0 as u128;
    for i in 0..notes.len() {
        total += notes.get(i).value;
    }
    total
}

/// Over the same notes, settled and pending, `try_sub` and `pop_notes` leave the call's public
/// inputs identical field for field: read requests, nullifiers, key validation requests, counters.
#[test]
unconstrained fn spend_emits_what_pop_notes_emits() {
    let s = setup();
    for _ in 0..7 {
        mint(s, s.user, 10, K);
    }
    mint(s, s.user, 40, L);
    // Discovers the minted notes, so the spends below can read them.
    assert_eq(balance(s, s.user), 110);
    let slot = LabelledToken::storage_layout().private_balances.slot;
    let owner = s.user;
    s.env.private_context_at(s.token, |context| {
        // A pending note, read by its unsiloed hash and nullified by its note hash.
        let set: PrivateSet<LabelledNote, &mut PrivateContext> = OwnedStateVariable::new(context, slot, owner);
        let _ = set.insert(LabelledNote { label: K, value: 20 });
        // Nullifications are not reported, so every spend below finds the same notes.
        let _ = OracleMock::mock("aztec_prv_notifyNullifiedNote");
        let start = *context;
        // Every note of the label (the limit), and a spend the preprocessor cuts after one note.
        let cases: [(u128, u32); 2] = [(85, MAX_NOTES), (15, 1)];
        for c in cases {
            let (amount, notes) = c;
            *context = start;
            let reference = pop_notes_spend(context, slot, owner, K, amount);
            let expected = context.finish();
            *context = start;
            let taken = LabelledBalanceSet::new(context, slot, owner).try_sub(K, amount);
            let got = context.finish();
            assert_eq(taken, reference);
            assert_eq(got.note_hash_read_requests.length, notes);
            assert_eq(got.nullifiers.length, notes);
            assert_eq(got.key_validation_requests_and_separators.length, 1);
            assert_eq(got.serialize(), expected.serialize());
        }
    });
}
