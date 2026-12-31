use crate::{LabelledToken, outputs::OUTPUT_SEED_CAPSULE, parts::LabelPart};
use asp_registry::{AspRootRegistry, label_check::LabelPath};
use aztec::{
    oracle::capsules,
    protocol::address::{AztecAddress, EthAddress},
    test::helpers::test_environment::TestEnvironment,
};
use bridge_stub::BridgeStub;

pub global NAME: str<31> = "Labelled USD0000000000000000000";
pub global SYMBOL: str<31> = "lUSD000000000000000000000000000";
pub global DECIMALS: u8 = 6;

pub global L: Field = 0x1abe1;
/// The output seed every test transaction draws from, unless a test stores its own.
pub global SEED: Field = 0x5eed;
pub global K: Field = 0x2abe1;

pub struct Setup {
    pub env: TestEnvironment,
    pub admin: AztecAddress,
    pub poster: AztecAddress,
    pub user: AztecAddress,
    pub stub: AztecAddress,
    pub registry: AztecAddress,
    pub token: AztecAddress,
}

/// The stub is the minter, holding neither a TEE registry nor its recipient, so discovery takes every output; the
/// real registry is deployed with nothing posted, `admin` as its admin and birth intake, `poster` as its poster.
pub unconstrained fn setup() -> Setup {
    let mut env = TestEnvironment::new();
    let admin = env.create_light_account();
    let poster = env.create_light_account();
    let registry = deploy_registry(&mut env, admin, poster);
    deploy_token(env, admin, poster, registry)
}

/// A registry with nothing posted: `admin` is its admin and birth intake, `poster` its poster.
pub unconstrained fn deploy_registry(
    env: &mut TestEnvironment,
    admin: AztecAddress,
    poster: AztecAddress,
) -> AztecAddress {
    env.deploy("@asp_registry/AspRootRegistry").with_public_initializer(
        admin,
        AspRootRegistry::interface().constructor(admin, poster, admin, EthAddress::from_field(0xa5a5), 900),
    )
}

/// As `setup`, but the token points at `registry`, which may be no contract at all.
pub unconstrained fn setup_with_registry(registry: AztecAddress) -> Setup {
    let mut env = TestEnvironment::new();
    let admin = env.create_light_account();
    deploy_token(env, admin, AztecAddress::zero(), registry)
}

unconstrained fn deploy_token(
    mut env: TestEnvironment,
    admin: AztecAddress,
    poster: AztecAddress,
    registry: AztecAddress,
) -> Setup {
    let user = env.create_light_account();
    let stub = env.deploy("@bridge_stub/BridgeStub").without_initializer();
    env.call_public(admin, BridgeStub::at(stub).set_tee(EthAddress::zero(), AztecAddress::zero()));
    let init = LabelledToken::interface().constructor(NAME, SYMBOL, DECIMALS, stub, registry);
    let token = env.deploy("LabelledToken").with_public_initializer(admin, init);
    store_seed(env, token, SEED);
    Setup { env, admin, poster, user, stub, registry, token }
}

/// Leaves `seed` as `token`'s output seed for every later transaction. A client draws a fresh one per transaction;
/// a test may keep one, since its outputs only need to differ within a transaction.
pub unconstrained fn store_seed(env: TestEnvironment, token: AztecAddress, seed: Field) {
    env.utility_context_at(token, |_| capsules::store(token, OUTPUT_SEED_CAPSULE, seed, AztecAddress::zero()));
}

/// Removes `token`'s output seed.
pub unconstrained fn drop_seed(env: TestEnvironment, token: AztecAddress) {
    env.utility_context_at(token, |_| capsules::delete(token, OUTPUT_SEED_CAPSULE, AztecAddress::zero()));
}

/// A posting time far enough past genesis that any freshness window around it is in the future.
pub unconstrained fn t0(s: Setup) -> u64 {
    s.env.last_block_timestamp() + 100_000
}

/// The poster posts both roots at `now`, as read from an Ethereum block of that time, retiring the prior.
pub unconstrained fn post(s: Setup, now: u64, sequence: u64, pool_root: Field, birth_root: Field) {
    post_kept(s, now, sequence, pool_root, birth_root, 0);
}

/// As `post`, keeping `keep_prior` as the prior root when it names the record this post replaces.
pub unconstrained fn post_kept(
    s: Setup,
    now: u64,
    sequence: u64,
    pool_root: Field,
    birth_root: Field,
    keep_prior: Field,
) {
    s.env.set_next_block_timestamp(now);
    // The token reads no list length, so any length the registry accepts will do.
    s.env.call_public(
        s.poster,
        AspRootRegistry::at(s.registry).post_root(
            sequence,
            pool_root,
            birth_root,
            100 + sequence,
            now,
            1,
            (birth_root != 0) as u32,
            keep_prior,
        ),
    );
}

/// Posts both roots at `t0` and anchors the next private call one second later.
pub unconstrained fn post_now(s: Setup, pool_root: Field, birth_root: Field) {
    let now = t0(s);
    post(s, now, 1, pool_root, birth_root);
    s.env.mine_block_at(now + 1);
}

pub unconstrained fn transfer(
    s: Setup,
    from: AztecAddress,
    to: AztecAddress,
    amount: u128,
    label: Field,
    path: LabelPath,
) {
    s.env.call_private(from, LabelledToken::at(s.token).transfer_private(to, amount, label, path));
}

pub unconstrained fn mint(s: Setup, to: AztecAddress, amount: u128, label: Field) {
    s.env.call_private(to, BridgeStub::at(s.stub).mint(s.token, to, amount, label));
}

pub unconstrained fn ragequit(s: Setup, from: AztecAddress, amount: u128, label: Field) {
    s.env.call_private(from, BridgeStub::at(s.stub).ragequit(s.token, amount, label));
}

/// The stub's screened exit burn of `from`'s notes, as the hub's private exit makes it.
pub unconstrained fn exit_checked(s: Setup, from: AztecAddress, amount: u128, label: Field, path: LabelPath) {
    s.env.call_private(
        from,
        BridgeStub::at(s.stub).exit_checked(s.token, amount, label, path),
    );
}

/// The stub's screened exit burn of two of `from`'s labels, as the hub's private exit pair makes it.
pub unconstrained fn exit_checked_pair(s: Setup, from: AztecAddress, parts: [LabelPart; 2]) {
    s.env.call_private(
        from,
        BridgeStub::at(s.stub).exit_checked_pair(
            s.token,
            [parts[0].amount, parts[1].amount],
            [parts[0].label, parts[1].label],
            [parts[0].path, parts[1].path],
        ),
    );
}

pub unconstrained fn labels(s: Setup, owner: AztecAddress) -> BoundedVec<(Field, u128), 16> {
    s.env.execute_utility(LabelledToken::at(s.token).private_balances_by_label(owner, 0))
}

pub unconstrained fn values(
    s: Setup,
    owner: AztecAddress,
    label: Field,
    start: u32,
) -> BoundedVec<u128, 10> {
    s.env.execute_utility(LabelledToken::at(s.token).private_notes_by_label(owner, label, start))
}

pub unconstrained fn balance(s: Setup, owner: AztecAddress) -> u128 {
    s.env.execute_utility(LabelledToken::at(s.token).balance_of_private(owner))
}

/// `owner` holds exactly these `(label, balance)` entries, in this order.
pub unconstrained fn assert_labels<let N: u32>(
    s: Setup,
    owner: AztecAddress,
    want: [(Field, u128); N],
) {
    let got = labels(s, owner);
    assert_eq(got.len(), N);
    for i in 0..N {
        assert(got.get(i) == want[i]);
    }
}
