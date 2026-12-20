// Shield births and paid requests: `PublicLabelledNote`s in `public_notes`, which no protected spend selects.
use crate::{
    LabelledToken,
    note::{LabelledNote, PublicLabelledNote},
    test::{
        paths::{BIRTH_ROOT, POOL_PATHS, POOL_ROOT},
        utils::{
            assert_labels, assert_public_labels, balance, L, mint, post_now, public_balance, public_labels,
            public_note_balance, ragequit, setup, Setup, unshield,
        },
    },
};
use aztec::{
    note::note_interface::{NoteHash, NoteType},
    protocol::{address::AztecAddress, traits::{FromField, Packable}},
};

/// `user` holds 50 publicly, unshielded from a pool note.
unconstrained fn funded() -> Setup {
    let s = setup();
    mint(s, s.user, 50, L);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    unshield(s, s.user, 50, L, POOL_PATHS[0]);
    s
}

unconstrained fn shield_to(s: Setup, to: AztecAddress, amount: u128) -> Field {
    s.env.call_private(s.user, LabelledToken::at(s.token).shield(to, amount));
    let held = public_labels(s, to);
    held.get(held.len() - 1).0
}

unconstrained fn unshield_public_notes(s: Setup, from: AztecAddress, amount: u128, label: Field) {
    s.env.call_private(from, LabelledToken::at(s.token).unshield_public_notes(amount, label));
}

// Sync's compute functions are the contract's own: the type id and the slot both come from the sender, so a message
// stores a note only as a `PublicLabelledNote` in `public_notes`, and never anything in `private_balances`.
#[test]
unconstrained fn sync_stores_only_a_public_labelled_note_in_public_notes() {
    let owner = AztecAddress::from_field(50);
    let token = AztecAddress::from_field(51);
    let public_slot = LabelledToken::storage_layout().public_notes.slot;
    let private_slot = LabelledToken::storage_layout().private_balances.slot;
    let public_id = PublicLabelledNote::get_id();
    let labelled_id = LabelledNote::get_id();
    assert(public_id != labelled_id);
    let note = PublicLabelledNote { label: L, value: 5 };
    let packed = BoundedVec::from_array(note.pack());
    let hash = |slot: Field, id: Field| LabelledToken::_compute_note_hash(packed, owner, slot, id, token, 7);
    assert_eq(hash(public_slot, public_id), Option::some(note.compute_note_hash(owner, public_slot, 7)));
    assert(hash(private_slot, public_id).is_none());
    assert(hash(public_slot, labelled_id).is_none());
    assert(hash(private_slot, labelled_id).is_none());
    let mut long = packed;
    long.push(0);
    assert(LabelledToken::_compute_note_hash(long, owner, public_slot, public_id, token, 7).is_none());
    let nullifier = |slot: Field, id: Field| LabelledToken::_compute_note_nullifier(1, packed, owner, slot, id, token, 7);
    assert(nullifier(private_slot, labelled_id).is_none());
    assert(nullifier(private_slot, public_id).is_none());
}

// The same fields and hash: a public note is told apart by its type id and its slot alone.
#[test]
fn public_note_hashes_as_a_labelled_note() {
    let owner = AztecAddress::from_field(50);
    assert_eq(
        PublicLabelledNote { label: 7, value: 17 }.compute_note_hash(owner, 13, 42),
        LabelledNote { label: 7, value: 17 }.compute_note_hash(owner, 13, 42),
    );
}

// A recipient's device finds the shield's note through the standard message, in `public_notes` only.
#[test]
unconstrained fn shield_writes_a_public_note() {
    let mut s = funded();
    let to = s.env.create_light_account();
    let label = shield_to(s, to, 30);
    assert_public_labels(s, to, [(label, 30)]);
    assert_eq(public_note_balance(s, to), 30);
    assert_eq(balance(s, to), 0);
}

#[test]
unconstrained fn unshield_public_notes_credits_the_public_balance_and_keeps_change() {
    let s = funded();
    let label = shield_to(s, s.user, 40);
    assert_eq(public_balance(s, s.user), 10);
    unshield_public_notes(s, s.user, 25, label);
    assert_eq(public_balance(s, s.user), 35);
    assert_public_labels(s, s.user, [(label, 15)]);
    unshield_public_notes(s, s.user, 15, label);
    assert_eq(public_balance(s, s.user), 50);
    assert_eq(public_note_balance(s, s.user), 0);
}

// No label check: all of `public_notes`' value entered from public balances.
#[test]
unconstrained fn unshield_public_notes_needs_no_registry_root() {
    let s = funded();
    let label = shield_to(s, s.user, 20);
    unshield_public_notes(s, s.user, 20, label);
    assert_eq(public_balance(s, s.user), 50);
}

#[test(should_fail_with = "Balance too low")]
unconstrained fn unshield_public_notes_failure_over_balance() {
    let s = funded();
    let label = shield_to(s, s.user, 20);
    unshield_public_notes(s, s.user, 21, label);
}

#[test(should_fail_with = "zero amount")]
unconstrained fn unshield_public_notes_failure_zero_amount() {
    let s = funded();
    let label = shield_to(s, s.user, 20);
    unshield_public_notes(s, s.user, 0, label);
}

// A private note of the same label stays where it is: the unshield draws on `public_notes` alone.
#[test(should_fail_with = "Balance too low")]
unconstrained fn unshield_public_notes_failure_private_note_only() {
    let s = setup();
    mint(s, s.user, 20, L);
    unshield_public_notes(s, s.user, 20, L);
}

// And a protected spend draws on `private_balances` alone.
#[test(should_fail_with = "Balance too low")]
unconstrained fn ragequit_never_selects_a_public_note() {
    let s = funded();
    let label = shield_to(s, s.user, 20);
    assert_labels(s, s.user, []);
    ragequit(s, s.user, 20, label);
}
