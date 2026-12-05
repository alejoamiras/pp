// `exit_private_pair` in TXE. As in `exit_private.nr`, each refusal the hub makes before the burn asks 11
// of a label holding 10, so a hub that burned first would fail with the token's `Balance too low`.
// TXE reports no L2-to-L1 messages, and it marks every call revertible and anchors it at the latest
// block: the message for the sum, the setup-phase refusal and the revert on a changed root run on the
// local network (bridge-core's hub suite, `pairs.network.test.ts`).

use crate::test::utils::{
    BIRTH_ROOT, deposit, fund, Hub, label_balance, only_pool_label, PORTAL_A, post_pool_root, post_pool_root_at,
    post_pool_root_kept, register_a, setup_with_asp,
};
use crate::TokenBridgeHub;
use aztec::{
    ephemeral::EphemeralArray,
    event::event_interface::EventInterface,
    oracle::message_processing::get_tx_effects,
    protocol::{
        address::{AztecAddress, EthAddress}, constants::DOM_SEP__EVENT_LOG_TAG, hash::compute_log_tag,
        traits::{FromField, ToField},
    },
    test::helpers::txe_oracles::get_last_tx_effects,
};
use labelled_token::parts::LabelPart;
use pp_hash::{hash_1, hash_2, LabelPath, MAX_DEPTH};

global PAYEE: EthAddress = EthAddress::from_field(0xbeef);

pub struct Pair {
    pub h: Hub,
    pub user: AztecAddress,
    pub token: AztecAddress,
    pub labels: [Field; 2],
}

/// The path of `labels[i]` in a pool list of exactly `labels`, beside the fixed birth root.
fn path_of(labels: [Field; 2], i: u32) -> LabelPath {
    let mut siblings = [0; MAX_DEPTH];
    siblings[0] = hash_1([labels[1 - i]]);
    siblings[1] = only_pool_label().siblings[0];
    LabelPath { index: i as u32, depth: 2, siblings }
}

fn part(p: Pair, amount: u128, i: u32) -> LabelPart {
    LabelPart { amount, label: p.labels[i], path: path_of(p.labels, i) }
}

/// A registered token and an account holding 10 privately under each of two pool labels, both listed.
unconstrained fn holder() -> Pair {
    let mut h = setup_with_asp();
    let user = h.env.create_light_account();
    let token = register_a(h);
    let mut a = deposit();
    a.amount = 10;
    let mut b = deposit();
    b.amount = 10;
    b.nullifier = 0x4e11f1e8;
    b.label = 0x2abe1;
    fund(h, token, PORTAL_A, user, a);
    fund(h, token, PORTAL_A, user, b);
    let labels = [a.label, b.label];
    post_pool_root(h, hash_2([hash_1([labels[0]]), hash_1([labels[1]])]));
    Pair { h, user, token, labels }
}

unconstrained fn exit_pair(p: Pair, from: AztecAddress, payee: EthAddress, parts: [LabelPart; 2]) {
    p.h.env.call_private(from, TokenBridgeHub::at(p.h.hub).exit_private_pair(p.token, payee, parts));
}

// The ticket carries the sum, and nothing else public is emitted: no holder, no per-label share.
#[test]
unconstrained fn exit_pair_one_ticket_for_the_sum() {
    let p = holder();
    exit_pair(p, p.user, PAYEE, [part(p, 4, 0), part(p, 6, 1)]);
    let tx_hash = get_last_tx_effects().tx_hash;
    let effect = p.h.env.utility_context(|_| get_tx_effects(EphemeralArray::from_array([tx_hash])).get(0)).unwrap();
    assert_eq(effect.revert_code, 0);

    let ticket_tag = compute_log_tag(
        TokenBridgeHub::PublicExitTicket::get_event_type_id().to_field(),
        DOM_SEP__EVENT_LOG_TAG,
    );
    let expected = [4, p.h.hub.to_field(), ticket_tag, p.token.to_field(), PAYEE.to_field(), 10];
    let logs = effect.public_logs;
    assert_eq(logs.length, 6);
    for i in 0..6 {
        assert_eq(logs.payload[i], expected[i]);
    }
    assert_eq(label_balance(p.h, p.token, p.user, p.labels[0]), 6);
    assert_eq(label_balance(p.h, p.token, p.user, p.labels[1]), 4);
}

// The sum is 4, so only the token's per-part check refuses it.
#[test(should_fail_with = "zero amount")]
unconstrained fn exit_pair_failure_zero_part() {
    let p = holder();
    exit_pair(p, p.user, PAYEE, [part(p, 4, 0), part(p, 0, 1)]);
}

#[test(should_fail_with = "ZeroPayee")]
unconstrained fn exit_pair_failure_zero_payee() {
    let p = holder();
    exit_pair(p, p.user, EthAddress::zero(), [part(p, 11, 0), part(p, 1, 1)]);
}

#[test(should_fail_with = "exit payee is the portal")]
unconstrained fn exit_pair_failure_portal_payee() {
    let p = holder();
    exit_pair(p, p.user, PORTAL_A, [part(p, 11, 0), part(p, 1, 1)]);
}

// The second post lists the first label alone; a check of the first label only would burn both.
#[test(should_fail_with = "NotMember")]
unconstrained fn exit_pair_failure_second_label_revoked() {
    let p = holder();
    post_pool_root_at(p.h, 2, hash_1([p.labels[0]]));
    let first = LabelPart { amount: 4, label: p.labels[0], path: only_pool_label() };
    exit_pair(p, p.user, PAYEE, [first, part(p, 6, 1)]);
}

global THIRD: Field = 0x3abe1;

/// Posts a record whose pool list adds `THIRD` after `holder`'s two labels, keeping `holder`'s record as
/// the prior.
unconstrained fn post_kept_addition(p: Pair) {
    let pair = hash_2([hash_1([p.labels[0]]), hash_1([p.labels[1]])]);
    post_pool_root_kept(p.h, 2, hash_2([pair, hash_1([THIRD])]), 3, hash_2([pair, BIRTH_ROOT]));
}

/// The path of `labels[i]` in the record `post_kept_addition` posts.
fn added_path_of(labels: [Field; 2], i: u32) -> LabelPath {
    let mut siblings = [0; MAX_DEPTH];
    siblings[0] = hash_1([labels[1 - i]]);
    siblings[1] = hash_1([THIRD]);
    siblings[2] = BIRTH_ROOT;
    LabelPath { index: i as u32, depth: 3, siblings }
}

// After a post that only adds, both live roots serve a pair, at any age.
#[test]
unconstrained fn exit_pair_on_either_live_root_at_any_age() {
    let p = holder();
    post_kept_addition(p);
    p.h.env.mine_block_at(p.h.env.last_block_timestamp() + 10 * 365 * 86_400);
    exit_pair(p, p.user, PAYEE, [part(p, 4, 0), part(p, 6, 1)]);
    let added = |amount: u128, i: u32| LabelPart { amount, label: p.labels[i], path: added_path_of(p.labels, i) };
    exit_pair(p, p.user, PAYEE, [added(1, 0), added(2, 1)]);
    assert_eq(label_balance(p.h, p.token, p.user, p.labels[0]), 5);
    assert_eq(label_balance(p.h, p.token, p.user, p.labels[1]), 2);
}

// The first label fixes the root for both: a second label proved against the other live root fails.
#[test(should_fail_with = "NotMember")]
unconstrained fn exit_pair_failure_mixed_roots() {
    let p = holder();
    post_kept_addition(p);
    let second = LabelPart { amount: 6, label: p.labels[1], path: added_path_of(p.labels, 1) };
    exit_pair(p, p.user, PAYEE, [part(p, 4, 0), second]);
}

// The hub burns its caller's notes only: another account naming both labels holds none of them.
#[test(should_fail_with = "Balance too low")]
unconstrained fn exit_pair_failure_other_accounts_labels() {
    let mut p = holder();
    let stranger = p.h.env.create_light_account();
    exit_pair(p, stranger, PAYEE, [part(p, 4, 0), part(p, 6, 1)]);
}
