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
    messages::{
        discovery::private_notes::process_private_note_msg, encoding::decode_message,
        logs::note::encode_private_note_message, processing::validate_and_store_enqueued_notes_and_events,
    },
    note::{note_interface::{NoteHash, NoteType}, NoteMessage},
    protocol::{address::AztecAddress, traits::{FromField, Packable}},
    state_vars::{OwnedStateVariable, PrivateSet},
    test::helpers::txe_oracles::get_last_tx_effects,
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
    let s = setup();
    let owner = s.user;
    let token = s.token;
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
    // A nullifier needs the owner's keys: with a keyless owner every `none` below would hold whatever the gate did.
    s.env.utility_context_at(token, |_| {
        let nullifier = |slot: Field, id: Field| LabelledToken::_compute_note_nullifier(1, packed, owner, slot, id, token, 7);
        assert(nullifier(public_slot, public_id).is_some());
        assert(nullifier(private_slot, public_id).is_none());
        assert(nullifier(public_slot, labelled_id).is_none());
        assert(nullifier(private_slot, labelled_id).is_none());
    });
}

// The credit is the token's own step, so nobody can raise a public balance through it.
#[test(should_fail_with = "Function finish_unshield_public_notes can only be called by the same contract")]
unconstrained fn finish_unshield_public_notes_failure_not_self() {
    let s = setup();
    s.env.call_public(s.user, LabelledToken::at(s.token).finish_unshield_public_notes(s.user, 1));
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

/// Delivers a standard note message for `packed` at `slot`, of type `note_type_id`, to `owner` through aztec-nr's
/// note-message processing with the contract's own compute functions, which `sync_state` passes it, against the last
/// transaction: the one that wrote the note's hash.
unconstrained fn deliver_through_sync<let N: u32>(
    s: Setup,
    owner: AztecAddress,
    plaintext: [Field; N],
) {
    let effects = get_last_tx_effects();
    let (_, metadata, content) = decode_message(BoundedVec::from_array(plaintext)).unwrap();
    s.env.utility_context_at(s.token, |_| {
        process_private_note_msg(
            s.token,
            effects.tx_hash,
            effects.note_hashes,
            effects.nullifiers.get(0),
            LabelledToken::_compute_note_hash,
            LabelledToken::_compute_note_nullifier,
            metadata,
            content,
        );
        validate_and_store_enqueued_notes_and_events(owner);
    });
}

/// Writes `notes` at `slot` for `owner` straight into the token's storage, in one transaction of the token: the
/// module's one way into a note set.
unconstrained fn write_notes<Note, let N: u32>(
    s: Setup,
    owner: AztecAddress,
    slot: Field,
    notes: [Note; N],
) -> BoundedVec<NoteMessage<Note>, N>
where
    Note: NoteType + NoteHash + Eq + Packable,
{
    s.env.private_context_at(s.token, |context| {
        let set = PrivateSet::new(context, slot, owner);
        let mut out = BoundedVec::new();
        for i in 0..N {
            out.push(set.insert(notes[i]));
        }
        out
    })
}

/// Writes `note` at `slot` for `owner` in a transaction of the token, then delivers its message through sync.
unconstrained fn written_then_synced_public(s: Setup, owner: AztecAddress, slot: Field, note: PublicLabelledNote) {
    let randomness = write_notes(s, owner, slot, [note]).get(0).get_new_note().randomness;
    deliver_through_sync(s, owner, encode_private_note_message(note, owner, slot, randomness));
}

unconstrained fn written_then_synced_labelled(s: Setup, owner: AztecAddress, slot: Field, note: LabelledNote) {
    let randomness = write_notes(s, owner, slot, [note]).get(0).get_new_note().randomness;
    deliver_through_sync(s, owner, encode_private_note_message(note, owner, slot, randomness));
}

// Sync's own pipeline, against transactions that really hold each note's hash: it stores a `PublicLabelledNote` at
// `public_notes`' slot, and drops a `LabelledNote`, or either type at the other set's slot, storing nothing anywhere.
#[test]
unconstrained fn sync_pipeline_stores_a_public_note_and_drops_every_other_pairing() {
    let mut s = setup();
    let public_slot = LabelledToken::storage_layout().public_notes.slot;
    let private_slot = LabelledToken::storage_layout().private_balances.slot;
    let stored = s.env.create_light_account();
    written_then_synced_public(s, stored, public_slot, PublicLabelledNote { label: L, value: 5 });
    assert_public_labels(s, stored, [(L, 5)]);
    assert_eq(balance(s, stored), 0);
    let dropped = s.env.create_light_account();
    written_then_synced_public(s, dropped, private_slot, PublicLabelledNote { label: L, value: 5 });
    written_then_synced_labelled(s, dropped, private_slot, LabelledNote { label: L, value: 5 });
    written_then_synced_labelled(s, dropped, public_slot, LabelledNote { label: L, value: 5 });
    assert_eq(public_note_balance(s, dropped), 0);
    assert_eq(balance(s, dropped), 0);
}

/// `owner` holds nine public notes of one unit under `label`, written straight into `public_notes`: no entry point
/// gives one label more than one public note at a time.
unconstrained fn plant_nine_public_notes(s: Setup, owner: AztecAddress, label: Field) {
    let slot = LabelledToken::storage_layout().public_notes.slot;
    let written = write_notes(s, owner, slot, [PublicLabelledNote { label, value: 1 }; 9]);
    for m in 0..written.len() {
        s.env.discover_note_at(s.token, written.get(m));
    }
}

// The set's eight-note cap: eight notes of one label unshield in one call…
#[test]
unconstrained fn unshield_public_notes_within_eight_notes() {
    let s = setup();
    plant_nine_public_notes(s, s.user, L);
    unshield_public_notes(s, s.user, 8, L);
    assert_eq(public_balance(s, s.user), 8);
    assert_eq(public_note_balance(s, s.user), 1);
}

// …and a ninth is out of reach.
#[test(should_fail_with = "Balance too low")]
unconstrained fn unshield_public_notes_failure_nine_notes() {
    let s = setup();
    plant_nine_public_notes(s, s.user, L);
    unshield_public_notes(s, s.user, 9, L);
}
