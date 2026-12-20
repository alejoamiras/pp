use crate::AspRootRegistry::{self, BirthIntakeChanged, ListSizes, PosterChanged, RootPosted, RootRecord};
use crate::test::utils::{BIRTH_ROOT, current, event_logs, post_at, post_kept_at, POOL_ROOT, raw_sizes, setup, sizes};
use crate::update_lock::{update_delay_of, UPDATE_DELAY};
use pp_hash::hash_2;
use aztec::{
    protocol::{address::AztecAddress, constants::CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS, traits::ToField},
    test::helpers::test_environment::TestEnvironment,
};

#[test(should_fail_with = "zero admin")]
unconstrained fn constructor_rejects_zero_admin() {
    let mut env = TestEnvironment::new();
    let deployer = env.create_light_account();
    let _ = env.deploy("AspRootRegistry").with_public_initializer(
        deployer,
        AspRootRegistry::interface().constructor(AztecAddress::zero(), deployer, deployer),
    );
}

#[test]
unconstrained fn constructor_locks_class_updates() {
    let s = setup();
    let delay = s.env.public_context_at(
        CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS,
        |context| update_delay_of(context, s.registry),
    );
    assert_eq(delay, UPDATE_DELAY);
}

#[test(should_fail_with = "Attempted to emit duplicate nullifier")]
unconstrained fn constructor_rejects_second_call() {
    let s = setup();
    s.env.call_public(s.admin, AspRootRegistry::at(s.registry).constructor(s.admin, s.poster, s.intake));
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
    // A kept prior, so the reset must clear both roots.
    post_kept_at(s, s.t0 + 1, 2, POOL_ROOT + 1, BIRTH_ROOT, hash_2([POOL_ROOT, BIRTH_ROOT]));
    assert_eq(current(s).prior_root, hash_2([POOL_ROOT, BIRTH_ROOT]));
    s.env.call_public(s.admin, AspRootRegistry::at(s.registry).set_poster(next));
    assert_eq(
        current(s),
        RootRecord { sequence: 3, pool_root: 0, birth_root: 0, l1_block: 0, root_time: 0, root: 0, prior_root: 0 },
    );
    assert_eq(sizes(s), ListSizes { pool: 0, birth: 0 });
    assert_eq(raw_sizes(s), [0, 0]);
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

#[test(should_fail_with = "not admin")]
unconstrained fn set_birth_intake_rejects_non_admin() {
    let mut s = setup();
    let stranger = s.env.create_light_account();
    s.env.call_public(stranger, AspRootRegistry::at(s.registry).set_birth_intake(stranger));
}

#[test(should_fail_with = "not admin")]
unconstrained fn set_birth_intake_rejects_poster() {
    let s = setup();
    s.env.call_public(s.poster, AspRootRegistry::at(s.registry).set_birth_intake(s.poster));
}

#[test]
unconstrained fn set_birth_intake_updates() {
    let s = setup();
    s.env.call_public(s.admin, AspRootRegistry::at(s.registry).set_birth_intake(AztecAddress::zero()));
    assert_eq(s.env.view_public(AspRootRegistry::at(s.registry).get_birth_intake()), AztecAddress::zero());
}

#[test]
unconstrained fn writes_preserve_admin() {
    let mut s = setup();
    let next = s.env.create_light_account();
    post_at(s, s.poster, s.t0, 1, 100, s.t0);
    s.env.call_public(s.admin, AspRootRegistry::at(s.registry).set_birth_intake(next));
    s.env.call_public(s.admin, AspRootRegistry::at(s.registry).set_poster(next));
    assert_eq(s.env.view_public(AspRootRegistry::at(s.registry).get_admin()), s.admin);
}

#[test]
unconstrained fn set_poster_emits_poster_changed() {
    let s = setup();
    post_at(s, s.poster, s.t0, 1, 100, s.t0);
    // The new poster differs from the caller and the old poster, so the payload shows which it carries.
    s.env.call_public(s.admin, AspRootRegistry::at(s.registry).set_poster(s.intake));
    let logs = event_logs::<PosterChanged, 2>(s);
    assert_eq(logs.len(), 1);
    assert_eq(logs.get(0), [2, s.intake.to_field()]);
    assert_eq(event_logs::<RootPosted, 9>(s).len(), 0);
}

#[test]
unconstrained fn set_birth_intake_emits_birth_intake_changed() {
    let s = setup();
    s.env.call_public(s.admin, AspRootRegistry::at(s.registry).set_birth_intake(s.poster));
    let logs = event_logs::<BirthIntakeChanged, 1>(s);
    assert_eq(logs.len(), 1);
    assert_eq(logs.get(0), [s.poster.to_field()]);
}

// Every entry point checks the constructor ran; a registry deployed without it would answer from unset state.
#[test(should_fail_with = "Not initialized")]
unconstrained fn uninitialized_registry_refuses_calls() {
    let mut s = setup();
    let bare = s.env.deploy("AspRootRegistry").without_initializer();
    let _ = s.env.view_public(AspRootRegistry::at(bare).get_admin());
}
