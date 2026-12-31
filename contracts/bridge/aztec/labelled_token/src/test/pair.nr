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
    // 15 takes 2 notes with 5 change, 20 takes 2 exactly: 2 recipient notes + 1 change; the protocol's
    // nullifier, 4 notes and one sequence nullifier per recipient delivery; one log per note.
    assert_eq(today, (3, 7, 3));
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

// 8 + 6 notes, exact: 14 notes and 2 recipient deliveries are 16 nullifiers, the call's limit.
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

// The same 14 notes to a first contact: its handshake runs in a nested call, so the limit is the same.
#[test]
unconstrained fn pair_eight_and_six_notes_fits_first_contact() {
    let mut s = setup();
    notes(s, 0, 8);
    notes(s, 1, 6);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    let fresh = s.env.create_light_account();
    pair(s, fresh, [part(80, 0), part(60, 1)]);
    assert_eq(balance(s, fresh), 140);
}

// 8 + 7 notes, exact: with the 2 recipient deliveries, 17 nullifiers, one past the call's limit, refused
// before any change or delivery is written.
#[test(should_fail_with = "too many notes")]
unconstrained fn pair_eight_and_seven_notes_refused() {
    let s = setup();
    notes(s, 0, 8);
    notes(s, 1, 7);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    warm(s, s.admin);
    pair(s, s.admin, [part(80, 0), part(70, 1)]);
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

#[test(should_fail_with = "zero amount")]
unconstrained fn pair_failure_first_part_zero() {
    let s = setup();
    mint(s, s.user, 40, K);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    pair(s, s.admin, [LabelPart { amount: 0, label: L, path: POOL_PATHS[0] }, part(20, 1)]);
}

// The second label's proof refuses a zero-depth path as the first label's does.
#[test(should_fail_with = "path depth zero")]
unconstrained fn pair_failure_second_part_depth_zero() {
    let s = setup();
    mint(s, s.user, 50, L);
    mint(s, s.user, 40, K);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    let mut path = POOL_PATHS[1];
    path.depth = 0;
    pair(s, s.admin, [part(20, 0), LabelPart { amount: 20, label: K, path }]);
}

// Under one label each part takes its own notes: 30 covers the first, 20 the second.
#[test]
unconstrained fn pair_same_label_takes_its_own_notes() {
    let s = setup();
    mint(s, s.user, 30, L);
    mint(s, s.user, 20, L);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    pair(s, s.admin, [part(20, 0), part(15, 0)]);
    assert_eq(balance(s, s.admin), 35);
    assert_eq(balance(s, s.user), 15);
}

// One note covers the sum of two same-label parts but not both parts: each part takes notes of its own.
#[test(should_fail_with = "Balance too low")]
unconstrained fn pair_failure_same_label_one_note() {
    let s = setup();
    mint(s, s.user, 50, L);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    pair(s, s.admin, [part(20, 0), part(15, 0)]);
}

#[test(should_fail_with = "zero recipient")]
unconstrained fn pair_failure_zero_recipient() {
    let s = setup();
    mint(s, s.user, 50, L);
    mint(s, s.user, 40, K);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    pair(s, AztecAddress::zero(), [part(20, 0), part(20, 1)]);
}

/// Two ten-unit notes in each of pool labels `0..W`; each part then pays 15: both notes and 5 change.
unconstrained fn two_notes_each<let W: u32>(s: Setup) -> [LabelPart; W] {
    let mut parts = [part(0, 0); W];
    for i in 0..W {
        notes(s, i, 2);
        parts[i] = part(15, i);
    }
    parts
}

// A first contact, change in both labels: 4 notes spent, both payments delivered, both changes returned.
#[test]
unconstrained fn pair_with_change_both_cold() {
    let mut s = setup();
    let parts = two_notes_each::<2>(s);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    let fresh = s.env.create_light_account();
    pair(s, fresh, parts);
    assert_eq(balance(s, fresh), 30);
}

// To oneself before the account's own pair is open, change in both labels.
#[test]
unconstrained fn pair_to_self_cold() {
    let s = setup();
    let parts = two_notes_each::<2>(s);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    pair(s, s.user, parts);
    assert_eq(balance(s, s.user), 40);
}

#[test]
unconstrained fn pair_to_self_warm() {
    let s = setup();
    let parts = two_notes_each::<2>(s);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    warm(s, s.user);
    pair(s, s.user, parts);
    assert_eq(balance(s, s.user), 50);
}

#[test(should_fail_with = "caller is not minter")]
unconstrained fn burn_checked_pair_failure_not_minter() {
    let s = setup();
    mint(s, s.user, 50, L);
    mint(s, s.user, 40, K);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    s.env.call_private(s.user, LabelledToken::at(s.token).burn_checked_pair(s.user, [part(20, 0), part(20, 1)]));
}
