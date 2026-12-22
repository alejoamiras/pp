// Claims, ragequits and public exits read no registry: a zero birth intake and a cleared record stop
// shields and checked spends, never a claim or an exit.

use crate::test::exit::{exit_public, public_balance, public_holder};
use crate::test::utils::{deposit, fund, Hub, label_balance, PORTAL_A, register_a, setup_with_asp};
use crate::TokenBridgeHub;
use asp_registry::AspRootRegistry;
use aztec::protocol::{address::{AztecAddress, EthAddress}, traits::FromField};

global PAYEE: EthAddress = EthAddress::from_field(0xbeef);

/// The admin sets the birth intake to zero, then replaces the poster, which clears the record's roots.
unconstrained fn pause_and_clear(h: Hub) {
    let registry = AspRootRegistry::at(h.registry);
    h.env.call_public(h.admin, registry.set_birth_intake(AztecAddress::zero()));
    h.env.call_public(h.admin, registry.set_poster(AztecAddress::from_field(0x9057e2)));
    assert(h.env.view_public(registry.get_birth_intake()).is_zero());
    let record = h.env.view_public(registry.get_current());
    assert_eq(record.root, 0);
    assert_eq(record.prior_root, 0);
}

#[test]
unconstrained fn claim_mints_while_the_registry_is_paused_and_cleared() {
    let mut h = setup_with_asp();
    let user = h.env.create_light_account();
    let token = register_a(h);
    pause_and_clear(h);
    let d = deposit();
    assert_eq(label_balance(h, token, user, d.label), 0);
    fund(h, token, PORTAL_A, user, d);
    assert_eq(label_balance(h, token, user, d.label), d.amount);
}

#[test]
unconstrained fn ragequit_burns_exactly_while_the_registry_is_paused_and_cleared() {
    let mut h = setup_with_asp();
    let user = h.env.create_light_account();
    let token = register_a(h);
    let mut d = deposit();
    d.amount = 10;
    fund(h, token, PORTAL_A, user, d);
    pause_and_clear(h);
    h.env.call_private(user, TokenBridgeHub::at(h.hub).ragequit(token, PAYEE, 4, d.label));
    assert_eq(label_balance(h, token, user, d.label), 6);
}

#[test]
unconstrained fn exit_public_burns_exactly_while_the_registry_is_paused_and_cleared() {
    let (h, user, token) = public_holder();
    pause_and_clear(h);
    exit_public(h, user, token, PAYEE, 4);
    assert_eq(public_balance(h, token, user), 6);
}
