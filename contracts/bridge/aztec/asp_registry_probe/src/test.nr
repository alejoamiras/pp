use crate::AspRegistryProbe;
use asp_registry::AspRootRegistry;
use aztec::{protocol::address::{AztecAddress, EthAddress}, test::helpers::test_environment::TestEnvironment};
use pp_hash::hash_2;

global POOL_A: Field = 0xa1;
global POOL_B: Field = 0xa2;
global POOL_C: Field = 0xa3;

mod check;

pub struct Setup {
    pub env: TestEnvironment,
    pub admin: AztecAddress,
    pub poster: AztecAddress,
    pub registry: AztecAddress,
    pub probe: AztecAddress,
    pub t0: u64,
}

pub unconstrained fn setup() -> Setup {
    let mut env = TestEnvironment::new();
    let admin = env.create_light_account();
    let poster = env.create_light_account();
    let registry = env.deploy("@asp_registry/AspRootRegistry").with_public_initializer(
        admin,
        AspRootRegistry::interface().constructor(admin, poster, EthAddress::from_field(0xa5a5), 900),
    );
    let probe = env.deploy("AspRegistryProbe").with_public_initializer(
        admin,
        AspRegistryProbe::interface().constructor(registry),
    );
    let t0 = env.last_block_timestamp() + 100_000;
    Setup { env, admin, poster, registry, probe, t0 }
}

/// Posts as the poster. `keep_prior` is the root the poster vouches the new list contains, or 0 to retire.
pub unconstrained fn post(s: Setup, now: u64, sequence: u64, pool_root: Field, keep_prior: Field) {
    s.env.set_next_block_timestamp(now);
    // The probe reads no list length, so any length the registry accepts will do.
    s.env.call_public(
        s.poster,
        AspRootRegistry::at(s.registry).post_root(sequence, pool_root, 100 + sequence, now, 1, keep_prior),
    );
}

/// The registry root over `pool_root`.
fn root_of(pool_root: Field) -> Field {
    hash_2([pool_root, 0])
}

unconstrained fn live_at(s: Setup, now: u64, expected: Field) {
    s.env.set_next_block_timestamp(now);
    s.env.call_public(s.admin, AspRegistryProbe::at(s.probe).live(expected));
}

#[test]
unconstrained fn assert_live_accepts_current() {
    let s = setup();
    post(s, s.t0, 1, POOL_A, 0);
    live_at(s, s.t0 + 1, root_of(POOL_A));
}

// No record ages out: a root posted ten years ago still serves.
#[test]
unconstrained fn assert_live_accepts_any_age() {
    let s = setup();
    post(s, s.t0, 1, POOL_A, 0);
    live_at(s, s.t0 + 10 * 365 * 86_400, root_of(POOL_A));
}

#[test]
unconstrained fn assert_live_accepts_prior_after_kept_change() {
    let s = setup();
    post(s, s.t0, 1, POOL_A, 0);
    post(s, s.t0 + 1, 2, POOL_B, root_of(POOL_A));
    live_at(s, s.t0 + 2, root_of(POOL_A));
    live_at(s, s.t0 + 3, root_of(POOL_B));
}

// A re-post of the same list keeps the live prior: it is no new record for the two-root rule.
#[test]
unconstrained fn assert_live_keeps_prior_across_identical_repost() {
    let s = setup();
    post(s, s.t0, 1, POOL_A, 0);
    post(s, s.t0 + 1, 2, POOL_B, root_of(POOL_A));
    post(s, s.t0 + 2, 3, POOL_B, root_of(POOL_B));
    live_at(s, s.t0 + 3, root_of(POOL_A));
}

// A root that is current again serves again, as the list it commits to is the current one.
#[test]
unconstrained fn assert_live_accepts_restored_root() {
    let s = setup();
    post(s, s.t0, 1, POOL_A, 0);
    post(s, s.t0 + 1, 2, POOL_B, 0);
    post(s, s.t0 + 2, 3, POOL_A, 0);
    live_at(s, s.t0 + 3, root_of(POOL_A));
}

#[test(should_fail_with = "root retired")]
unconstrained fn assert_live_rejects_prior_after_retiring_change() {
    let s = setup();
    post(s, s.t0, 1, POOL_A, 0);
    post(s, s.t0 + 1, 2, POOL_B, 0);
    live_at(s, s.t0 + 2, root_of(POOL_A));
}

// The poster vouched for another record than the one this post replaces: retired.
#[test(should_fail_with = "root retired")]
unconstrained fn assert_live_rejects_prior_kept_for_another_record() {
    let s = setup();
    post(s, s.t0, 1, POOL_A, 0);
    post(s, s.t0 + 1, 2, POOL_B, root_of(POOL_C));
    live_at(s, s.t0 + 2, root_of(POOL_A));
}

#[test(should_fail_with = "root retired")]
unconstrained fn assert_live_rejects_root_two_posts_back() {
    let s = setup();
    post(s, s.t0, 1, POOL_A, 0);
    post(s, s.t0 + 1, 2, POOL_B, root_of(POOL_A));
    post(s, s.t0 + 2, 3, POOL_C, root_of(POOL_B));
    live_at(s, s.t0 + 3, root_of(POOL_A));
}

#[test(should_fail_with = "root retired")]
unconstrained fn assert_live_rejects_zero_on_retired_record() {
    let s = setup();
    post(s, s.t0, 1, POOL_A, 0);
    post(s, s.t0 + 1, 2, POOL_B, 0);
    live_at(s, s.t0 + 2, 0);
}

#[test(should_fail_with = "root retired")]
unconstrained fn assert_live_rejects_current_after_rotation() {
    let s = setup();
    post(s, s.t0, 1, POOL_A, 0);
    post(s, s.t0 + 1, 2, POOL_B, root_of(POOL_A));
    s.env.set_next_block_timestamp(s.t0 + 2);
    s.env.call_public(s.admin, AspRootRegistry::at(s.registry).set_poster(s.poster));
    live_at(s, s.t0 + 3, root_of(POOL_B));
}

#[test(should_fail_with = "root retired")]
unconstrained fn assert_live_rejects_prior_after_rotation() {
    let s = setup();
    post(s, s.t0, 1, POOL_A, 0);
    post(s, s.t0 + 1, 2, POOL_B, root_of(POOL_A));
    s.env.set_next_block_timestamp(s.t0 + 2);
    s.env.call_public(s.admin, AspRootRegistry::at(s.registry).set_poster(s.poster));
    live_at(s, s.t0 + 3, root_of(POOL_A));
}
