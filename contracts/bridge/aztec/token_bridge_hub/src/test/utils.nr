// TXE harness for the hub. The TXE never mines class-publication nullifiers, so `register_token`
// cannot complete here: it consumes, then fails at the publish. `register` stands in for it: it
// pre-registers the instance through the raw deploy oracle (`deployer = hub`, constructor not
// called), checks it against `derive_token`, and makes the two calls `register_token` enqueues, as
// the hub. Completed registration and leaf replay run in bridge-core's `test:hub`.

use crate::TokenBridgeHub;
use asp_registry::AspRootRegistry;
use aztec::{
    hash::compute_secret_hash,
    oracle::capsules,
    protocol::{
        address::{AztecAddress, EthAddress}, contract_class_id::ContractClassId,
        contract_instance::ContractInstance, traits::ToField, utils::field::field_from_bytes,
    },
    test::helpers::{test_environment::TestEnvironment, txe_oracles},
};
use bridge_message::bridge_content_v1;
use claim_secret_lib::derive_claim_secret;
use labelled_token::LabelledToken;
use labelled_token::outputs::OUTPUT_SEED_CAPSULE;
use pp_hash::{hash_2, LabelPath, MAX_DEPTH};
use register_hash_lib::{get_register_content_hash, register_secret_hash};

/// The sibling crate's committed artifact, resolved by the TXE as `<dir>/target/<pkg>-<Name>.json`.
pub global LABELLED_TOKEN: str<46> = "../labelled_token@labelled_token/LabelledToken";

/// The L1 factory identity the hub binds at construction — the only sender whose `register`
/// messages it consumes.
pub global FACTORY: EthAddress = EthAddress::from_field(0xFAC7);

/// The registry crate's committed artifact, read in place like `LABELLED_TOKEN`.
pub global ASP_REGISTRY: str<44> = "../asp_registry@asp_registry/AspRootRegistry";

/// The birth root beside every pool root these tests post; any non-zero value.
pub global BIRTH_ROOT: Field = 0xb127;

pub struct Hub {
    pub env: TestEnvironment,
    pub admin: AztecAddress,
    /// Zero unless the hub sits over a real registry (`setup_with_asp`).
    pub poster: AztecAddress,
    pub hub: AztecAddress,
    pub token_class_id: ContractClassId,
    pub registry: AztecAddress,
}

/// The L1 word for a 31-char string: `0x00 ‖ b0..b30` as a big-endian field, exactly what
/// PortalFactory.sol commits and what `FieldCompressedString` stores.
pub unconstrained fn word(s: str<31>) -> Field {
    field_from_bytes(s.as_bytes(), true)
}

/// Deploys a hub whose generation has no registry, as every stage A generation does.
pub unconstrained fn setup() -> Hub {
    setup_with_registry(AztecAddress::zero())
}

/// Deploys a hub over `registry`, which may be no contract at all.
pub unconstrained fn setup_with_registry(registry: AztecAddress) -> Hub {
    let mut env = TestEnvironment::new();
    let admin = env.create_light_account();
    deploy_hub(env, admin, AztecAddress::zero(), registry)
}

/// As `setup`, over a real registry with nothing posted: `admin` is its admin and birth intake,
/// `poster` its poster.
pub unconstrained fn setup_with_asp() -> Hub {
    let mut env = TestEnvironment::new();
    let admin = env.create_light_account();
    let poster = env.create_light_account();
    let registry = env.deploy(ASP_REGISTRY).with_public_initializer(
        admin,
        AspRootRegistry::interface().constructor(admin, poster, admin, EthAddress::from_field(0xa5a5), 900),
    );
    deploy_hub(env, admin, poster, registry)
}

/// As `setup`, for a hub whose tokens' discovery takes S1s of keys `tee_registry` registered with `tee_l2_recipient`.
pub unconstrained fn setup_linked(tee_registry: EthAddress, tee_l2_recipient: AztecAddress) -> Hub {
    let mut env = TestEnvironment::new();
    let admin = env.create_light_account();
    deploy_linked_hub(env, admin, AztecAddress::zero(), AztecAddress::zero(), tee_registry, tee_l2_recipient)
}

/// A hub with neither a TEE registry nor its recipient.
unconstrained fn deploy_hub(
    env: TestEnvironment,
    admin: AztecAddress,
    poster: AztecAddress,
    registry: AztecAddress,
) -> Hub {
    deploy_linked_hub(env, admin, poster, registry, EthAddress::zero(), AztecAddress::zero())
}

/// The token class id is read off a throwaway instance registration because the TXE derives it
/// from the artifact it serves — there is no other source in a Noir test.
unconstrained fn deploy_linked_hub(
    mut env: TestEnvironment,
    admin: AztecAddress,
    poster: AztecAddress,
    registry: AztecAddress,
    tee_registry: EthAddress,
    tee_l2_recipient: AztecAddress,
) -> Hub {
    let probe = txe_oracles::deploy(
        LABELLED_TOKEN,
        "constructor",
        LabelledToken::interface()
            .constructor(
                "probe00000000000000000000000000",
                "PRB0000000000000000000000000000",
                0,
                AztecAddress::zero(),
                AztecAddress::zero(),
            )
            .args,
        0,
        0x50726f6265,
        AztecAddress::zero(),
        0,
    );
    let token_class_id = probe.original_contract_class_id;

    let hub_init =
        TokenBridgeHub::interface().constructor(token_class_id, FACTORY, registry, tee_registry, tee_l2_recipient);
    let hub = env.deploy("TokenBridgeHub").with_public_initializer(admin, hub_init);

    Hub { env, admin, poster, hub, token_class_id, registry }
}

/// The path of a pool label posted alone (`post_pool_root(h, hash_1([label]))`): its leaf is the pool
/// root, so the path is the join alone, beside `BIRTH_ROOT`.
pub fn only_pool_label() -> LabelPath {
    let mut siblings = [0; MAX_DEPTH];
    siblings[0] = BIRTH_ROOT;
    LabelPath { index: 0, depth: 1, siblings }
}

/// Posts `pool_root` (and a fixed birth root) as the registry's poster, then anchors the next
/// private call one second later, inside every freshness window.
pub unconstrained fn post_pool_root(h: Hub, pool_root: Field) {
    post_pool_root_at(h, 1, pool_root);
}

/// As `post_pool_root`, as the registry's `sequence`-th post. Each post names a later Ethereum block,
/// since `post_root` refuses a new time on the block it already holds.
pub unconstrained fn post_pool_root_at(h: Hub, sequence: u64, pool_root: Field) {
    post_pool_root_kept(h, sequence, pool_root, 1, 0);
}

/// As `post_pool_root_at`, from a pool list of `pool_size` leaves, keeping `keep_prior` as the prior root
/// when it names the record this replaces.
pub unconstrained fn post_pool_root_kept(h: Hub, sequence: u64, pool_root: Field, pool_size: u32, keep_prior: Field) {
    let now = h.env.last_block_timestamp() + 100_000;
    h.env.set_next_block_timestamp(now);
    h.env.call_public(
        h.poster,
        AspRootRegistry::at(h.registry).post_root(sequence, pool_root, BIRTH_ROOT, 100 + sequence, now, pool_size, 1, keep_prior),
    );
    h.env.mine_block_at(now + 1);
}

/// Registers the token instance the hub will derive for `erc20` (deployer = hub, salt = erc20,
/// constructor NOT called) and returns its address.
pub unconstrained fn pre_register_token(
    h: Hub,
    erc20: EthAddress,
    name: str<31>,
    symbol: str<31>,
    decimals: u8,
) -> AztecAddress {
    let instance: ContractInstance = txe_oracles::deploy(
        LABELLED_TOKEN,
        "constructor",
        LabelledToken::interface().constructor(name, symbol, decimals, h.hub, h.registry).args,
        0,
        erc20.to_field(),
        h.hub,
        // The immutables hash `derive_token` uses; any other value lands at another address.
        0,
    );
    instance.to_address()
}

/// Injects a `register` message exactly as the factory commits it.
pub unconstrained fn send_register_message(
    h: Hub,
    erc20: EthAddress,
    portal: EthAddress,
    name_word: Field,
    symbol_word: Field,
    decimals: u8,
) -> Field {
    send_register_message_from(h, FACTORY, erc20, portal, name_word, symbol_word, decimals)
}

pub unconstrained fn send_register_message_from(
    h: Hub,
    sender: EthAddress,
    erc20: EthAddress,
    portal: EthAddress,
    name_word: Field,
    symbol_word: Field,
    decimals: u8,
) -> Field {
    let content = get_register_content_hash(erc20, portal, name_word, symbol_word, decimals);
    h.env.send_l1_to_l2_message_from_secret_hash(content, register_secret_hash(), sender, h.hub)
}

// ── Two-token fixtures ─────────────────────────────────────────────────────────────────────

pub global ERC20_A: EthAddress = EthAddress::from_field(0xE2C20A);
pub global PORTAL_A: EthAddress = EthAddress::from_field(0x9017A1A);
pub global NAME_A: str<31> = "Token Alpha00000000000000000000";
pub global SYMBOL_A: str<31> = "ALP0000000000000000000000000000";
pub global ERC20_B: EthAddress = EthAddress::from_field(0xE2C20B);
pub global PORTAL_B: EthAddress = EthAddress::from_field(0x9017A1B);
pub global NAME_B: str<31> = "Token Beta000000000000000000000";
pub global SYMBOL_B: str<31> = "BET0000000000000000000000000000";
pub global DECIMALS: u8 = 18;

pub unconstrained fn register(
    h: Hub,
    erc20: EthAddress,
    portal: EthAddress,
    name: str<31>,
    symbol: str<31>,
    decimals: u8,
) -> AztecAddress {
    let token = pre_register_token(h, erc20, name, symbol, decimals);
    assert_eq(
        token,
        TokenBridgeHub::derive_token(h.hub, h.token_class_id, erc20, name, symbol, decimals, h.registry),
    );
    h.env.call_public(h.hub, LabelledToken::at(token).constructor(name, symbol, decimals, h.hub, h.registry));
    h.env.call_public(h.hub, TokenBridgeHub::at(h.hub)._register(erc20, portal, token));
    // The token's outputs draw from the transaction's seed, which a client leaves in a capsule; one serves the test.
    h.env.utility_context_at(token, |_| capsules::store(token, OUTPUT_SEED_CAPSULE, 0x5eed, AztecAddress::zero()));
    token
}

pub unconstrained fn register_a(h: Hub) -> AztecAddress {
    register(h, ERC20_A, PORTAL_A, NAME_A, SYMBOL_A, DECIMALS)
}

// ── Pool deposits ──────────────────────────────────────────────────────────────────────────

/// What a pool withdrawal hands the portal and the claimant: the claim takes every field back.
pub struct Deposit {
    pub amount: u128,
    pub nullifier: Field,
    pub change_precommitment: Field,
    pub label: Field,
    pub claim_salt: Field,
}

pub fn deposit() -> Deposit {
    Deposit {
        amount: 900,
        nullifier: 0x4e11f1e7,
        change_precommitment: 0x9c0a17,
        label: 0x1abe1,
        claim_salt: 0x5a17,
    }
}

/// Injects the bridge message a portal sends for `d`, its secret bound to `recipient`.
pub unconstrained fn send_bridge_message(
    h: Hub,
    portal: EthAddress,
    recipient: AztecAddress,
    d: Deposit,
) -> Field {
    let content =
        bridge_content_v1(d.nullifier, hash_2([d.change_precommitment, d.label]), d.amount);
    let secret_hash = compute_secret_hash([derive_claim_secret(d.claim_salt, recipient)]);
    h.env.send_l1_to_l2_message_from_secret_hash(content, secret_hash, portal, h.hub)
}

pub unconstrained fn claim(h: Hub, caller: AztecAddress, token: AztecAddress, d: Deposit, leaf: Field) {
    h.env.call_private(
        caller,
        TokenBridgeHub::at(h.hub).claim_from_pool(
            token,
            d.amount,
            d.nullifier,
            d.change_precommitment,
            d.label,
            d.claim_salt,
            leaf,
        ),
    );
}

/// Bridges `d` from `portal` to `owner` and claims it.
pub unconstrained fn fund(h: Hub, token: AztecAddress, portal: EthAddress, owner: AztecAddress, d: Deposit) {
    let leaf = send_bridge_message(h, portal, owner, d);
    claim(h, owner, token, d, leaf);
}

/// `owner`'s private balance of `label`; zero when it holds none.
pub unconstrained fn label_balance(h: Hub, token: AztecAddress, owner: AztecAddress, label: Field) -> u128 {
    let labels = h.env.execute_utility(LabelledToken::at(token).private_balances_by_label(owner, 0));
    let mut total = 0 as u128;
    for i in 0..labels.len() {
        let (l, sum) = labels.get(i);
        if l == label {
            total += sum;
        }
    }
    total
}
