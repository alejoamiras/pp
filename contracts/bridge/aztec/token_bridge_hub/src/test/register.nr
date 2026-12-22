use crate::test::utils::{
    DECIMALS, ERC20_A, ERC20_B, NAME_A, NAME_B, PORTAL_A, PORTAL_B, pre_register_token, register,
    register_a, send_register_message, send_register_message_from, setup, SYMBOL_A, SYMBOL_B, word,
};
use crate::TokenBridgeHub;
use asp_registry::update_lock::update_delay_of;
use aztec::protocol::{
    address::{AztecAddress, EthAddress}, constants::CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS, traits::FromField,
};
use labelled_token::LabelledToken;

global ERC20: EthAddress = ERC20_A;
global PORTAL: EthAddress = PORTAL_A;
global NAME: str<31> = NAME_A;
global SYMBOL: str<31> = SYMBOL_A;

/// Calls `register_token` for `ERC20` from a fresh account that holds no role.
unconstrained fn register_token(
    mut h: crate::test::utils::Hub,
    portal: EthAddress,
    name_word: Field,
    symbol_word: Field,
    decimals: u8,
    leaf: Field,
) {
    let stranger = h.env.create_light_account();
    h.env.call_private(
        stranger,
        TokenBridgeHub::at(h.hub).register_token(ERC20, portal, name_word, symbol_word, decimals, leaf),
    );
}

// ── Refusals before the publish ────────────────────────────────────────────────────────────
// Each fails at the consume, before anything is published or enqueued, so the TXE's missing class
// nullifiers never come into it.

#[test(should_fail_with = "No L1 to L2 message found")]
unconstrained fn wrong_metadata_fails_before_any_side_effect() {
    let h = setup();
    let (name_word, symbol_word) = (word(NAME), word(SYMBOL));
    let leaf = send_register_message(h, ERC20, PORTAL, name_word, symbol_word, DECIMALS);
    register_token(h, PORTAL, name_word, symbol_word, 6, leaf);
}

// A `register` leaf from any L1 sender but the factory is invisible to the hub: the message is keyed
// by its sender, so a look-alike factory cannot attest a portal.
#[test(should_fail_with = "No L1 to L2 message found")]
unconstrained fn register_from_foreign_sender_rejected() {
    let h = setup();
    let (name_word, symbol_word) = (word(NAME), word(SYMBOL));
    let leaf = send_register_message_from(
        h,
        EthAddress::from_field(0xBAD),
        ERC20,
        PORTAL,
        name_word,
        symbol_word,
        DECIMALS,
    );
    register_token(h, PORTAL, name_word, symbol_word, DECIMALS, leaf);
}

// The portal is inside the hashed content: binding a different portal than the factory attested is
// a different message.
#[test(should_fail_with = "No L1 to L2 message found")]
unconstrained fn register_with_swapped_portal_rejected() {
    let h = setup();
    let (name_word, symbol_word) = (word(NAME), word(SYMBOL));
    let leaf = send_register_message(h, ERC20, PORTAL, name_word, symbol_word, DECIMALS);
    register_token(h, EthAddress::from_field(0xBAD), name_word, symbol_word, DECIMALS, leaf);
}

// Every attested field is inside the content hash: a client that swaps or mistypes a word is
// binding a message that does not exist.
#[test(should_fail_with = "No L1 to L2 message found")]
unconstrained fn register_with_swapped_words_rejected() {
    let h = setup();
    let (name_word, symbol_word) = (word(NAME), word(SYMBOL));
    let leaf = send_register_message(h, ERC20, PORTAL, name_word, symbol_word, DECIMALS);
    register_token(h, PORTAL, symbol_word, name_word, DECIMALS, leaf);
}

#[test(should_fail_with = "No L1 to L2 message found")]
unconstrained fn register_with_wrong_name_word_rejected() {
    let h = setup();
    let (name_word, symbol_word) = (word(NAME), word(SYMBOL));
    let leaf = send_register_message(h, ERC20, PORTAL, name_word, symbol_word, DECIMALS);
    register_token(h, PORTAL, word(NAME_B), symbol_word, DECIMALS, leaf);
}

// The factory's leaf is consumed and the publish then dies on the class nullifier the TXE never
// mined: pins that `register_token`, called by a stranger, consumes with the factory secret and
// reaches the publish. `_register` is only_self, so a check on the registrant would sit before it.
#[test(should_fail_with = "is reading an unknown nullifier")]
unconstrained fn register_token_reaches_the_publish() {
    let h = setup();
    let _ = pre_register_token(h, ERC20, NAME, SYMBOL, DECIMALS);
    let (name_word, symbol_word) = (word(NAME), word(SYMBOL));
    let leaf = send_register_message(h, ERC20, PORTAL, name_word, symbol_word, DECIMALS);
    register_token(h, PORTAL, name_word, symbol_word, DECIMALS, leaf);
}

// ── First registration wins ────────────────────────────────────────────────────────────────
// Fixtures for `_register`'s guard alone: the real factory never sends a second leaf for one ERC-20
// (`PortalFactory.sol` returns the existing portal), so these call `_register` as the hub directly.

// Another token for the same ERC-20 dies on `token_of`'s initialization nullifier.
#[test(should_fail_with = "Attempted to emit duplicate nullifier")]
unconstrained fn second_registration_for_same_erc20_rejected() {
    let h = setup();
    let _ = register_a(h);
    let other = AztecAddress::from_field(0x07e1);
    h.env.call_public(h.hub, TokenBridgeHub::at(h.hub)._register(ERC20, PORTAL, other));
}

// The same token under another portal dies on `portal_of`'s initialization nullifier.
#[test(should_fail_with = "Attempted to emit duplicate nullifier")]
unconstrained fn second_registration_of_same_token_other_portal_rejected() {
    let h = setup();
    let token = register_a(h);
    h.env.call_public(h.hub, TokenBridgeHub::at(h.hub)._register(ERC20_B, PORTAL_B, token));
}

// ── Two tokens, discovery, decimals range ──────────────────────────────────────────────────

#[test]
unconstrained fn two_tokens_register_independently() {
    let h = setup();
    let a = register_a(h);
    let b = register(h, ERC20_B, PORTAL_B, NAME_B, SYMBOL_B, 6);
    assert(a != b);
    assert(h.env.view_public(TokenBridgeHub::at(h.hub).token_for(ERC20_A)) == a);
    assert(h.env.view_public(TokenBridgeHub::at(h.hub).token_for(ERC20_B)) == b);
    assert(h.env.view_public(TokenBridgeHub::at(h.hub).portal_for(a)) == PORTAL_A);
    assert(h.env.view_public(TokenBridgeHub::at(h.hub).portal_for(b)) == PORTAL_B);
    assert(h.env.view_public(LabelledToken::at(a).decimals()) == DECIMALS);
    assert(h.env.view_public(LabelledToken::at(b).decimals()) == 6);
}

// The token's lock comes from its constructor, run as `register_token` runs it: after the hub published the
// instance, which the registry requires of whoever sets a delay.
#[test]
unconstrained fn hub_and_token_lock_class_updates() {
    let h = setup();
    let token = register_a(h);
    let hub = h.hub;
    let (hub_delay, token_delay) = h.env.public_context_at(
        CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS,
        |context| (update_delay_of(context, hub), update_delay_of(context, token)),
    );
    // About ten years, as a literal: a comparison with `UPDATE_DELAY` would pass any value it is set to.
    assert_eq(hub_delay, 315_360_000);
    assert_eq(token_delay, 315_360_000);
}

#[test]
unconstrained fn discovery_reads_zero_for_unregistered() {
    let h = setup();
    assert(h.env.view_public(TokenBridgeHub::at(h.hub).token_for(ERC20_A)) == AztecAddress::zero());
    assert(
        h.env.view_public(TokenBridgeHub::at(h.hub).portal_for(AztecAddress::from_field(0x1234)))
            == EthAddress::zero(),
    );
}

#[test]
unconstrained fn decimals_extremes_register() {
    let h = setup();
    let zero = register(h, ERC20_A, PORTAL_A, NAME_A, SYMBOL_A, 0);
    let max = register(h, ERC20_B, PORTAL_B, NAME_B, SYMBOL_B, 255);
    assert(h.env.view_public(LabelledToken::at(zero).decimals()) == 0);
    assert(h.env.view_public(LabelledToken::at(max).decimals()) == 255);
}
