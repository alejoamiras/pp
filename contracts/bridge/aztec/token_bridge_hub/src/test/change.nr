//! A holder's claims and change reach it without opening a handshake for its own pair: the claim's mint, and
//! every path that writes change: the ragequit, the private exit, a send and an unshield.

use crate::test::utils::{
    claim, deposit, fund, Hub, label_balance, only_pool_label, PORTAL_A, post_pool_root, register_a, send_bridge_message,
    setup, setup_with_asp,
};
use crate::TokenBridgeHub;
use aztec::{
    ephemeral::EphemeralArray,
    oracle::message_processing::get_tx_effects,
    protocol::{
        address::{AztecAddress, EthAddress},
        blob_data::TxEffect,
        constants::DOM_SEP__NON_INTERACTIVE_HANDSHAKE_LOG_TAG,
        hash::{compute_log_tag, compute_siloed_private_log_first_field},
        traits::ToField,
    },
    standard_addresses::STANDARD_HANDSHAKE_REGISTRY_ADDRESS,
    test::helpers::txe_oracles::get_last_tx_effects,
};
use labelled_token::LabelledToken;
use pp_hash::hash_1;

global PAYEE: EthAddress = EthAddress::from_field(0xbeef);

unconstrained fn last_effect(h: Hub) -> TxEffect {
    let tx_hash = get_last_tx_effects().tx_hash;
    h.env.utility_context(|_| get_tx_effects(EphemeralArray::from_array([tx_hash])).get(0)).unwrap()
}

/// The private logs of `effect` that announce a non-interactive handshake to `to`: the registry announces each
/// one under this tag, siloed under its own address.
unconstrained fn announcements(effect: TxEffect, to: AztecAddress) -> u32 {
    let tag = compute_siloed_private_log_first_field(
        STANDARD_HANDSHAKE_REGISTRY_ADDRESS,
        compute_log_tag(to.to_field(), DOM_SEP__NON_INTERACTIVE_HANDSHAKE_LOG_TAG),
    );
    let mut n = 0;
    for i in 0..effect.private_logs.len() {
        let log = effect.private_logs[i];
        if (log.length != 0) & (log.fields[0] == tag) {
            n += 1;
        }
    }
    n
}

/// A bridged payer pays a fresh account 6 of its posted deposit label, so the holder has made no delivery yet.
unconstrained fn received() -> (Hub, AztecAddress, AztecAddress, Field) {
    let mut h = setup_with_asp();
    let payer = h.env.create_light_account();
    let token = register_a(h);
    let mut d = deposit();
    d.amount = 10;
    fund(h, token, PORTAL_A, payer, d);
    post_pool_root(h, hash_1([d.label]));
    let holder = h.env.create_light_account();
    h.env.call_private(payer, LabelledToken::at(token).transfer_private(holder, 6, d.label, only_pool_label()));
    // The count sees a handshake when one is opened: the payer's first note to the holder announces one.
    assert_eq(announcements(last_effect(h), holder), 1);
    (h, holder, token, d.label)
}

#[test]
unconstrained fn first_ragequit_with_change_opens_no_own_handshake() {
    let (h, holder, token, label) = received();
    h.env.call_private(holder, TokenBridgeHub::at(h.hub).ragequit(token, PAYEE, 4, label));
    assert_eq(announcements(last_effect(h), holder), 0);
    assert_eq(label_balance(h, token, holder, label), 2);
}

#[test]
unconstrained fn first_private_exit_with_change_opens_no_own_handshake() {
    let (h, holder, token, label) = received();
    h.env.call_private(holder, TokenBridgeHub::at(h.hub).exit_private(token, PAYEE, 4, label, only_pool_label()));
    assert_eq(announcements(last_effect(h), holder), 0);
    assert_eq(label_balance(h, token, holder, label), 2);
}

#[test]
unconstrained fn first_send_with_change_opens_no_own_handshake() {
    let (mut h, holder, token, label) = received();
    let other = h.env.create_light_account();
    h.env.call_private(holder, LabelledToken::at(token).transfer_private(other, 1, label, only_pool_label()));
    assert_eq(announcements(last_effect(h), holder), 0);
    assert_eq(label_balance(h, token, holder, label), 5);
}

#[test]
unconstrained fn first_unshield_with_change_opens_no_own_handshake() {
    let (h, holder, token, label) = received();
    h.env.call_private(holder, LabelledToken::at(token).unshield(4, label, only_pool_label()));
    assert_eq(announcements(last_effect(h), holder), 0);
    assert_eq(label_balance(h, token, holder, label), 2);
}

#[test]
unconstrained fn first_claims_open_no_own_handshake() {
    let mut h = setup();
    let user = h.env.create_light_account();
    let token = register_a(h);
    let d = deposit();
    claim(h, user, token, d, send_bridge_message(h, PORTAL_A, user, d));
    assert_eq(announcements(last_effect(h), user), 0);
    let mut e = deposit();
    e.nullifier += 1;
    e.label += 1;
    claim(h, user, token, e, send_bridge_message(h, PORTAL_A, user, e));
    assert_eq(announcements(last_effect(h), user), 0);
    assert_eq(h.env.execute_utility(LabelledToken::at(token).balance_of_private(user)), d.amount + e.amount);
}
