use crate::{
    discovery::output_note,
    LabelledToken,
    note::LabelledNote,
    outputs::{DOM_SEP__PP_OUTPUT_RANDOMNESS, OUTPUT_EFFECT_ID, OUTPUT_SEED_CAPSULE},
    test::{paths::{BIRTH_ROOT, POOL_PATHS, POOL_ROOT}, utils::{drop_seed, L, mint, post_now, SEED, setup, store_seed}},
};
use asp_registry::label_check::LabelPath;
use aztec::{
    note::note_interface::{NoteHash, NoteType},
    protocol::{
        hash::{
            compute_note_hash_nonce, compute_siloed_note_hash, compute_unique_note_hash, poseidon2_hash_with_separator,
        },
        traits::Packable,
    },
    test::helpers::txe_oracles::{get_last_call_offchain_effects, get_last_tx_effects},
};

/// Two slots of one label paid to the caller itself: each nested `pay_label` writes a change of 5 and a note of 5,
/// all four under one owner, label, value and slot, so only their randomness tells them apart.
#[test]
unconstrained fn outputs_draw_distinct_randomness_across_frames() {
    let s = setup();
    mint(s, s.user, 10, L);
    mint(s, s.user, 10, L);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    let mut amounts = [0; 8];
    let mut labels = [0; 8];
    let mut paths: [LabelPath; 8] = [POOL_PATHS[0]; 8];
    for i in 0..2 {
        amounts[i] = 5;
        labels[i] = L;
        paths[i] = POOL_PATHS[0];
    }
    s.env.call_private(s.user, LabelledToken::at(s.token).transfer_private_labels(s.user, amounts, labels, paths));

    let slot = LabelledToken::storage_layout().private_balances.slot;
    let effects = get_last_call_offchain_effects();
    let landed = get_last_tx_effects();
    let mut k = 0;
    for i in 0..effects.len() {
        let e = effects.get(i);
        if e.get(0) == OUTPUT_EFFECT_ID {
            let want = poseidon2_hash_with_separator([SEED, k as Field], DOM_SEP__PP_OUTPUT_RANDOMNESS);
            assert_eq(e.get(3), want, "the k-th output takes the k-th randomness of the transaction");
            let siloed = compute_siloed_note_hash(s.token, LabelledNote { label: L, value: 5 }.compute_note_hash(s.user, slot, want));
            let mut found = false;
            for j in 0..landed.note_hashes.len() {
                let nonce = compute_note_hash_nonce(landed.nullifiers.get(0), j);
                found |= compute_unique_note_hash(nonce, siloed) == landed.note_hashes.get(j);
            }
            assert(found, "every reported output landed");
            k += 1;
        }
    }
    assert_eq(k, 4);
    assert_eq(
        s.env.execute_utility(LabelledToken::at(s.token).private_notes_by_label(s.user, L, 0)),
        BoundedVec::from_array([5, 5, 5, 5]),
    );
}

#[test(should_fail_with = "no output seed")]
unconstrained fn output_failure_without_seed() {
    let s = setup();
    drop_seed(s.env, s.token);
    mint(s, s.user, 10, L);
}

#[test(should_fail_with = "zero output seed")]
unconstrained fn output_failure_zero_seed() {
    let s = setup();
    store_seed(s.env, s.token, 0);
    mint(s, s.user, 10, L);
}

// The message's type id and slot are both the sender's: the handler stores only a `LabelledNote` in
// `private_balances`.
#[test]
unconstrained fn output_message_names_balances_note_only() {
    let slot = LabelledToken::storage_layout().private_balances.slot;
    let packed = BoundedVec::from_array(LabelledNote { label: L, value: 5 }.pack());
    let id = LabelledNote::get_id();
    assert(output_note(packed, slot, id).is_some());
    assert(output_note(packed, slot + 1, id).is_none());
    assert(output_note(packed, slot, id + 1).is_none());
    let mut long = packed;
    long.push(0);
    assert(output_note(long, slot, id).is_none());
}

// `@pp/bridge-core`'s `OUTPUT_SEED_SLOT` holds the same value.
#[test]
unconstrained fn output_seed_capsule_slot_is_pinned() {
    assert_eq(OUTPUT_SEED_CAPSULE, 0x00489e4912527d98e468224b503704fed54376bb612c5f6505f42ba6776557be);
}
