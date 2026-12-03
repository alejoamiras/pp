// `unshield_pair`'s private side and its credit. TXE marks every call revertible and anchors it at the
// latest block, so the setup-phase refusal and the revert on a changed root run on the local network
// (bridge-core's hub suite, `pairs.network.test.ts`).
use crate::{
    LabelledToken,
    parts::LabelPart,
    test::{
        paths::{BIRTH_ROOT, POOL_LABELS, POOL_PATHS, POOL_ROOT},
        utils::{assert_public_logs, event_tag, K, L, labels, mint, post_now, public_balance, Setup, setup},
    },
};
use aztec::{protocol::traits::ToField, test::helpers::txe_oracles::get_last_tx_effects};

global SENTINEL: Field = 0x1ea7e01501975545617c2e694d931cb576b691a4a867fed81ebd3264;

fn part(amount: u128, i: u32) -> LabelPart {
    LabelPart { amount, label: POOL_LABELS[i], path: POOL_PATHS[i] }
}

unconstrained fn unshield_pair(s: Setup, parts: [LabelPart; 2]) {
    s.env.call_private(s.user, LabelledToken::at(s.token).unshield_pair(parts));
}

/// The user's private balance of `label`, whatever the order the view lists labels in.
unconstrained fn held(s: Setup, label: Field) -> u128 {
    let got = labels(s, s.user);
    let mut total = 0 as u128;
    for i in 0..got.len() {
        let (l, v) = got.get(i);
        if l == label {
            total += v;
        }
    }
    total
}

/// `user` holds 50 under `L` and 40 under `K`, both listed.
unconstrained fn two_labels() -> Setup {
    let s = setup();
    mint(s, s.user, 50, L);
    mint(s, s.user, 40, K);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    s
}

// One credit of the sum and one log: two credits would publish each label's share.
#[test]
unconstrained fn unshield_pair_credits_the_sum_once() {
    let s = two_labels();
    unshield_pair(s, [part(20, 0), part(15, 1)]);
    assert_public_logs(
        s,
        [4, s.token.to_field(), event_tag("Transfer((Field),(Field),u128)"), SENTINEL, s.user.to_field(), 35],
    );
    assert_eq(public_balance(s, s.user), 35);
    assert_eq(held(s, L), 30);
    assert_eq(held(s, K), 25);
}

// Each part takes its own notes: 30 covers the first, 20 the second, and both changes return under `L`.
#[test]
unconstrained fn unshield_pair_same_label_conserves_value() {
    let s = setup();
    mint(s, s.user, 30, L);
    mint(s, s.user, 20, L);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    unshield_pair(s, [part(20, 0), part(15, 0)]);
    assert_eq(public_balance(s, s.user), 35);
    assert_eq(held(s, L), 15);
}

// One note covers the sum but not two parts: the first part takes it, and its change is written only after
// both parts are covered.
#[test(should_fail_with = "Balance too low")]
unconstrained fn unshield_pair_same_label_one_note_refused() {
    let s = setup();
    mint(s, s.user, 50, L);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    unshield_pair(s, [part(20, 0), part(15, 0)]);
}

// Each part's 8-note cap, both full and both making change: 16 note nullifiers, the call's limit, since
// change spends none. Landed: the protocol's nullifier and the 16, the two change notes and their logs.
#[test]
unconstrained fn unshield_pair_eight_and_eight_notes_with_change_fits() {
    let s = setup();
    for _ in 0..8 {
        mint(s, s.user, 10, L);
        mint(s, s.user, 10, K);
    }
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    unshield_pair(s, [part(75, 0), part(75, 1)]);
    let fx = get_last_tx_effects();
    assert_eq((fx.note_hashes.len(), fx.nullifiers.len(), fx.private_logs.len()), (2, 17, 2));
    assert_eq(public_balance(s, s.user), 150);
    assert_eq(held(s, L), 5);
    assert_eq(held(s, K), 5);
}

// The sum would be non-zero, so only the per-part check refuses it.
#[test(should_fail_with = "zero amount")]
unconstrained fn unshield_pair_failure_zero_part() {
    let s = two_labels();
    unshield_pair(s, [part(20, 0), part(0, 1)]);
}

// 61 of the 90 held: the sum is covered, but `K` holds only 40.
#[test(should_fail_with = "Balance too low")]
unconstrained fn unshield_pair_failure_one_part_short() {
    let s = two_labels();
    unshield_pair(s, [part(20, 0), part(41, 1)]);
}

// The second part names `K` with `L`'s path; a check of the first label alone would credit both.
#[test(should_fail_with = "NotMember")]
unconstrained fn unshield_pair_failure_second_label_not_member() {
    let s = two_labels();
    unshield_pair(s, [part(20, 0), LabelPart { amount: 15, label: K, path: POOL_PATHS[0] }]);
}
