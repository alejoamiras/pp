use crate::{
    LabelledToken,
    parts::LabelPart,
    test::{
        paths::{BIRTH_PATHS, BIRTH_ROOT, POOL_LABELS, POOL_PATHS, POOL_ROOT},
        utils::{assert_labels, balance, K, L, mint, post_now, Setup, setup, transfer},
    },
};
use asp_registry::label_check::LabelPath;
use aztec::{protocol::address::AztecAddress, test::helpers::txe_oracles::get_last_tx_effects};

fn part(amount: u128, i: u32) -> LabelPart {
    LabelPart { amount, label: POOL_LABELS[i], path: POOL_PATHS[i] }
}

unconstrained fn pair(s: Setup, to: AztecAddress, parts: [LabelPart; 2]) {
    s.env.call_private(s.user, LabelledToken::at(s.token).transfer_private_pair(to, parts));
}

unconstrained fn four(s: Setup, to: AztecAddress, parts: [LabelPart; 4]) {
    s.env.call_private(s.user, LabelledToken::at(s.token).transfer_private_four(to, parts));
}

/// Today's path for the same parts: `transfer_private_labels`, one nested call per part.
unconstrained fn slots<let N: u32>(s: Setup, to: AztecAddress, parts: [LabelPart; N]) {
    let mut amounts = [0; 8];
    let mut labels = [0; 8];
    let mut paths: [LabelPath; 8] = [POOL_PATHS[0]; 8];
    for i in 0..N {
        amounts[i] = parts[i].amount;
        labels[i] = parts[i].label;
        paths[i] = parts[i].path;
    }
    s.env.call_private(
        s.user,
        LabelledToken::at(s.token).transfer_private_labels(to, amounts, labels, paths),
    );
}

/// The last transaction's landed note hashes, nullifiers and private logs.
unconstrained fn counts() -> (u32, u32, u32) {
    let fx = get_last_tx_effects();
    (fx.note_hashes.len(), fx.nullifiers.len(), fx.private_logs.len())
}

/// Mints `notes` ten-unit notes of pool label `i` to the user.
unconstrained fn notes(s: Setup, i: u32, notes: u32) {
    for _ in 0..notes {
        mint(s, s.user, 10, POOL_LABELS[i]);
    }
}

/// Lands the user's handshakes with `to` and with itself: a send with change from pool label 4.
unconstrained fn warm(s: Setup, to: AztecAddress) {
    mint(s, s.user, 10, POOL_LABELS[4]);
    transfer(s, s.user, to, 1, POOL_LABELS[4], POOL_PATHS[4]);
}

#[test]
unconstrained fn pair_pays_each_label_under_its_own_label() {
    let s = setup();
    mint(s, s.user, 50, L);
    mint(s, s.user, 40, K);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    pair(
        s,
        s.admin,
        [LabelPart { amount: 20, label: L, path: POOL_PATHS[0] }, LabelPart { amount: 40, label: K, path: POOL_PATHS[1] }],
    );
    assert_labels(s, s.user, [(L, 30)]);
    assert_labels(s, s.admin, [(L, 20), (K, 40)]);
}

// Both pairs warm: the same effects as today's path paying the same shapes.
#[test]
unconstrained fn pair_effects_equal_two_slots_warm() {
    let s = setup();
    for i in 0..4 {
        notes(s, i, 2);
    }
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    warm(s, s.admin);
    slots(s, s.admin, [part(15, 0), part(20, 1)]);
    let today = counts();
    pair(s, s.admin, [part(15, 2), part(20, 3)]);
    assert_eq(counts(), today);
    // 15 takes 2 notes with 5 change, 20 takes 2 exactly: 2 recipient notes + 1 change; 1 + 4 notes + 3
    // sequence nullifiers; one log per note.
    assert_eq(today, (3, 8, 3));
}

// A recipient cold in each send, the self pair warm: each delivery to it opens its own handshake on both paths.
#[test]
unconstrained fn pair_effects_equal_two_slots_first_contact() {
    let mut s = setup();
    for i in 0..4 {
        notes(s, i, 1);
    }
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    warm(s, s.user);
    let a = s.env.create_light_account();
    let b = s.env.create_light_account();
    slots(s, a, [part(5, 0), part(5, 1)]);
    let today = counts();
    pair(s, b, [part(5, 2), part(5, 3)]);
    assert_eq(counts(), today);
}

#[test]
unconstrained fn four_effects_equal_four_slots_warm() {
    let s = setup();
    for i in 0..4 {
        notes(s, i, 4);
    }
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    warm(s, s.admin);
    slots(s, s.admin, [part(15, 0), part(20, 1), part(5, 2), part(10, 3)]);
    let today = counts();
    four(s, s.admin, [part(15, 0), part(20, 1), part(5, 2), part(10, 3)]);
    assert_eq(counts(), today);
    assert_eq(balance(s, s.admin), 1 + 50 + 50);
}

// 8 + 6 notes, exact: 9 + 7 = 16 nullifiers, the call's limit.
#[test]
unconstrained fn pair_eight_and_six_notes_fits() {
    let s = setup();
    notes(s, 0, 8);
    notes(s, 1, 6);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    warm(s, s.admin);
    pair(s, s.admin, [part(80, 0), part(60, 1)]);
    assert_eq(balance(s, s.admin), 1 + 140);
}

// 8 + 7 notes, exact: 9 + 8 = 17 nullifiers, one past the call's limit.
#[test(should_fail_with = "push out of bounds")]
unconstrained fn pair_eight_and_seven_notes_refused() {
    let s = setup();
    notes(s, 0, 8);
    notes(s, 1, 7);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    warm(s, s.admin);
    pair(s, s.admin, [part(80, 0), part(70, 1)]);
}

#[test(should_fail_with = "Balance too low")]
unconstrained fn four_failure_third_note() {
    let s = setup();
    notes(s, 0, 3);
    for i in 1..4 {
        notes(s, i, 1);
    }
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    four(s, s.admin, [part(25, 0), part(5, 1), part(5, 2), part(5, 3)]);
}

#[test(should_fail_with = "Balance too low")]
unconstrained fn pair_failure_one_part_short() {
    let s = setup();
    mint(s, s.user, 50, L);
    mint(s, s.user, 40, K);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    pair(
        s,
        s.admin,
        [LabelPart { amount: 20, label: L, path: POOL_PATHS[0] }, LabelPart { amount: 41, label: K, path: POOL_PATHS[1] }],
    );
}

#[test(should_fail_with = "NotMember")]
unconstrained fn pair_failure_one_part_not_member() {
    let s = setup();
    mint(s, s.user, 50, L);
    mint(s, s.user, 40, K);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    pair(
        s,
        s.admin,
        [LabelPart { amount: 20, label: L, path: POOL_PATHS[0] }, LabelPart { amount: 40, label: K, path: BIRTH_PATHS[1] }],
    );
}

#[test(should_fail_with = "zero amount")]
unconstrained fn pair_failure_unused_part() {
    let s = setup();
    mint(s, s.user, 50, L);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    pair(s, s.admin, [LabelPart { amount: 20, label: L, path: POOL_PATHS[0] }, LabelPart { amount: 0, label: K, path: POOL_PATHS[1] }]);
}

#[test(should_fail_with = "zero recipient")]
unconstrained fn pair_failure_zero_recipient() {
    let s = setup();
    mint(s, s.user, 50, L);
    mint(s, s.user, 40, K);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    pair(s, AztecAddress::zero(), [part(20, 0), part(20, 1)]);
}
