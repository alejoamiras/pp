use crate::AspRootRegistry::{self, ListSizes, PosterChanged, RootPosted, RootRecord};
use crate::test::utils::{
    ASP_SIGNER, ASP_WINDOW, current, event_logs, post_at, post_kept_at, POOL_ROOT, raw_pool_size, setup, sizes,
};
use crate::update_lock::update_delay_of;
use pp_hash::hash_2;
use aztec::{
    hash::hash_args,
    macros::functions::initialization_utils::compute_initialization_hash,
    oracle::get_contract_instance::get_contract_instance,
    protocol::{
        abis::function_selector::FunctionSelector,
        address::{AztecAddress, EthAddress},
        constants::CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS,
        traits::{Deserialize, ToField},
    },
    test::helpers::test_environment::{DeployOptions, TestEnvironment},
};

/// Deploys with a fixed salt and secret, so the address depends only on the deployer and the arguments.
unconstrained fn deploy_with(
    env: &mut TestEnvironment,
    deployer: AztecAddress,
    admin: AztecAddress,
    signer: EthAddress,
    window: u32,
) -> AztecAddress {
    env.deploy_opts(DeployOptions::new().with_salt(7).with_secret(11), "AspRootRegistry").with_public_initializer(
        deployer,
        AspRootRegistry::interface().constructor(admin, deployer, signer, window),
    )
}

#[test(should_fail_with = "zero admin")]
unconstrained fn constructor_rejects_zero_admin() {
    let mut env = TestEnvironment::new();
    let deployer = env.create_light_account();
    let _ = env.deploy("AspRootRegistry").with_public_initializer(
        deployer,
        AspRootRegistry::interface().constructor(
            AztecAddress::zero(),
            deployer,
            EthAddress::from_field(ASP_SIGNER),
            ASP_WINDOW,
        ),
    );
}

// The address commits to the arguments in declaration order, and a verifier decodes the signer and the
// window from that preimage: the init hash is rebuilt here from literal fields, never from the call.
#[test]
unconstrained fn constructor_takes_admin_poster_signer_window_in_order() {
    let mut env = TestEnvironment::new();
    let admin = env.create_light_account();
    let poster = env.create_light_account();
    let deployer = env.create_light_account();
    let registry = env.deploy("AspRootRegistry").with_public_initializer(
        deployer,
        AspRootRegistry::interface().constructor(admin, poster, EthAddress::from_field(ASP_SIGNER), ASP_WINDOW),
    );
    let r = AspRootRegistry::at(registry);
    assert_eq(env.view_public(r.get_admin()), admin);
    assert_eq(env.view_public(r.get_poster()), poster);
    let selector = FunctionSelector::from_signature("constructor((Field),(Field),(Field),u32)");
    let args = [admin.to_field(), poster.to_field(), ASP_SIGNER, ASP_WINDOW as Field];
    let instance = env.utility_context(|_| get_contract_instance(registry));
    assert_eq(instance.initialization_hash, compute_initialization_hash(selector, hash_args(args)));
}

#[test(should_fail_with = "zero asp signer")]
unconstrained fn constructor_rejects_zero_asp_signer() {
    let mut env = TestEnvironment::new();
    let deployer = env.create_light_account();
    let _ = deploy_with(&mut env, deployer, deployer, EthAddress::zero(), ASP_WINDOW);
}

// `EthAddress`'s deserialization does not range-check, so the constructor must.
#[test(should_fail_with = "call to assert_max_bit_size")]
unconstrained fn constructor_rejects_wide_asp_signer() {
    let mut env = TestEnvironment::new();
    let deployer = env.create_light_account();
    let wide = EthAddress::deserialize([2.pow_32(160) + ASP_SIGNER]);
    let _ = deploy_with(&mut env, deployer, deployer, wide, ASP_WINDOW);
}

#[test(should_fail_with = "zero asp window")]
unconstrained fn constructor_rejects_zero_asp_window() {
    let mut env = TestEnvironment::new();
    let deployer = env.create_light_account();
    let _ = deploy_with(&mut env, deployer, deployer, EthAddress::from_field(ASP_SIGNER), 0);
}

// The registry stores neither value; its address is what binds them.
#[test]
unconstrained fn asp_signer_and_window_move_the_address() {
    let mut env = TestEnvironment::new();
    let deployer = env.create_light_account();
    let signer = EthAddress::from_field(ASP_SIGNER);
    let base = deploy_with(&mut env, deployer, deployer, signer, ASP_WINDOW);
    let other_signer = deploy_with(&mut env, deployer, deployer, EthAddress::from_field(ASP_SIGNER + 1), ASP_WINDOW);
    let other_window = deploy_with(&mut env, deployer, deployer, signer, ASP_WINDOW + 1);
    assert(base != other_signer);
    assert(base != other_window);
    assert(other_signer != other_window);
}

#[test]
unconstrained fn constructor_locks_class_updates() {
    let s = setup();
    let delay = s.env.public_context_at(
        CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS,
        |context| update_delay_of(context, s.registry),
    );
    // About ten years, as a literal: a comparison with `UPDATE_DELAY` would pass any value it is set to.
    assert_eq(delay, 315_360_000);
}

#[test(should_fail_with = "Attempted to emit duplicate nullifier")]
unconstrained fn constructor_rejects_second_call() {
    let s = setup();
    s.env.call_public(s.admin, AspRootRegistry::at(s.registry).constructor(
        s.admin,
        s.poster,
        EthAddress::from_field(ASP_SIGNER),
        ASP_WINDOW,
    ));
}

#[test(should_fail_with = "not admin")]
unconstrained fn set_poster_rejects_non_admin() {
    let mut s = setup();
    let stranger = s.env.create_light_account();
    s.env.call_public(stranger, AspRootRegistry::at(s.registry).set_poster(stranger));
}

#[test(should_fail_with = "not admin")]
unconstrained fn set_poster_rejects_poster() {
    let s = setup();
    s.env.call_public(s.poster, AspRootRegistry::at(s.registry).set_poster(s.poster));
}

#[test]
unconstrained fn set_poster_clears_record_at_next_sequence() {
    let mut s = setup();
    let next = s.env.create_light_account();
    post_at(s, s.poster, s.t0, 1, 100, s.t0 - 20);
    // A kept prior, so the reset must clear the root and its prior.
    post_kept_at(s, s.t0 + 1, 2, POOL_ROOT + 1, hash_2([POOL_ROOT, 0]));
    assert_eq(current(s).prior_root, hash_2([POOL_ROOT, 0]));
    s.env.call_public(s.admin, AspRootRegistry::at(s.registry).set_poster(next));
    assert_eq(current(s), RootRecord { sequence: 3, pool_root: 0, l1_block: 0, root_time: 0, root: 0, prior_root: 0 });
    assert_eq(sizes(s), ListSizes { pool: 0 });
    assert_eq(raw_pool_size(s), 0);
    assert_eq(s.env.view_public(AspRootRegistry::at(s.registry).get_poster()), next);
}

// The poster's own recovery: re-set as poster, its post prepared before the reset must not land.
#[test(should_fail_with = "sequence not next")]
unconstrained fn post_root_rejects_post_prepared_before_reset() {
    let s = setup();
    post_at(s, s.poster, s.t0, 1, 100, s.t0);
    s.env.call_public(s.admin, AspRootRegistry::at(s.registry).set_poster(s.poster));
    post_at(s, s.poster, s.t0 + 1, 2, 101, s.t0);
}

#[test]
unconstrained fn set_poster_twice_then_post_takes_next_sequence() {
    let s = setup();
    post_at(s, s.poster, s.t0, 1, 100, s.t0);
    s.env.call_public(s.admin, AspRootRegistry::at(s.registry).set_poster(s.poster));
    s.env.call_public(s.admin, AspRootRegistry::at(s.registry).set_poster(s.poster));
    assert_eq(current(s).sequence, 3);
    post_at(s, s.poster, s.t0 + 1, 4, 101, s.t0);
    assert_eq(current(s).sequence, 4);
}

#[test]
unconstrained fn set_poster_recovers_from_max_l1_block() {
    let mut s = setup();
    let next = s.env.create_light_account();
    post_at(s, s.poster, s.t0, 1, 0xffffffffffffffff, s.t0);
    s.env.call_public(s.admin, AspRootRegistry::at(s.registry).set_poster(next));
    post_at(s, next, s.t0 + 1, 3, 100, s.t0);
    assert_eq(current(s).l1_block, 100);
}

#[test(should_fail_with = "not poster")]
unconstrained fn post_root_rejects_replaced_poster() {
    let mut s = setup();
    let next = s.env.create_light_account();
    s.env.call_public(s.admin, AspRootRegistry::at(s.registry).set_poster(next));
    // The reset cleared at 1, so 2 is next: only the sender is wrong.
    post_at(s, s.poster, s.t0, 2, 100, s.t0);
}

#[test]
unconstrained fn post_root_accepts_new_poster_after_cleared_sequence() {
    let mut s = setup();
    let next = s.env.create_light_account();
    post_at(s, s.poster, s.t0, 1, 100, s.t0);
    s.env.call_public(s.admin, AspRootRegistry::at(s.registry).set_poster(next));
    post_at(s, next, s.t0 + 1, 3, 100, s.t0);
    assert_eq(current(s).sequence, 3);
}

#[test]
unconstrained fn writes_preserve_admin() {
    let mut s = setup();
    let next = s.env.create_light_account();
    post_at(s, s.poster, s.t0, 1, 100, s.t0);
    s.env.call_public(s.admin, AspRootRegistry::at(s.registry).set_poster(next));
    assert_eq(s.env.view_public(AspRootRegistry::at(s.registry).get_admin()), s.admin);
}

#[test]
unconstrained fn set_poster_emits_poster_changed() {
    let mut s = setup();
    let next = s.env.create_light_account();
    post_at(s, s.poster, s.t0, 1, 100, s.t0);
    // The new poster differs from the caller and the old poster, so the payload shows which it carries.
    s.env.call_public(s.admin, AspRootRegistry::at(s.registry).set_poster(next));
    let logs = event_logs::<PosterChanged, 2>(s);
    assert_eq(logs.len(), 1);
    assert_eq(logs.get(0), [2, next.to_field()]);
    assert_eq(event_logs::<RootPosted, 7>(s).len(), 0);
}

// Every entry point checks the constructor ran; a registry deployed without it would answer from unset state.
#[test(should_fail_with = "Not initialized")]
unconstrained fn uninitialized_registry_refuses_calls() {
    let mut s = setup();
    let bare = s.env.deploy("AspRootRegistry").without_initializer();
    let _ = s.env.view_public(AspRootRegistry::at(bare).get_admin());
}
