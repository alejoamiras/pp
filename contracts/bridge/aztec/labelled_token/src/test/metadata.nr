use crate::{LabelledToken, test::utils::{DECIMALS, NAME, setup, SYMBOL}};
use asp_registry::update_lock::update_delay_of;
use aztec::{
    protocol::{address::AztecAddress, constants::CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS},
    test::helpers::test_environment::TestEnvironment,
};
use compressed_string::FieldCompressedString;

#[test]
unconstrained fn views_match_constructor() {
    let s = setup();
    let t = LabelledToken::at(s.token);
    assert(s.env.view_public(t.name()) == FieldCompressedString::from_string(NAME));
    assert(s.env.view_public(t.symbol()) == FieldCompressedString::from_string(SYMBOL));
    assert(s.env.view_public(t.decimals()) == DECIMALS);
}

// Every entry point checks the constructor ran; a token deployed without it would answer from unset state.
#[test(should_fail_with = "Not initialized")]
unconstrained fn uninitialized_token_refuses_calls() {
    let mut s = setup();
    let bare = s.env.deploy("LabelledToken").without_initializer();
    let _ = s.env.view_public(LabelledToken::at(bare).decimals());
}

#[test(should_fail_with = "zero minter")]
unconstrained fn constructor_failure_zero_minter() {
    let mut env = TestEnvironment::new();
    let admin = env.create_light_account();
    let init = LabelledToken::interface().constructor(
        NAME,
        SYMBOL,
        DECIMALS,
        AztecAddress::zero(),
        AztecAddress::zero(),
    );
    let _ = env.deploy("LabelledToken").with_public_initializer(admin, init);
}

#[test]
unconstrained fn constructor_locks_class_updates() {
    let s = setup();
    let token = s.token;
    let delay = s.env.public_context_at(
        CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS,
        |context| update_delay_of(context, token),
    );
    // About ten years, as a literal: a comparison with `UPDATE_DELAY` would pass any value it is set to.
    assert_eq(delay, 315_360_000);
}
