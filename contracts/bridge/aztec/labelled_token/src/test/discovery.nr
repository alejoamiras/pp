// Discovery under the minter's link: what the handler stores, and the minter reads that fail the sync. Every check's
// verdict on a crafted S1 is pinned by keystone's `v1_validity_discovery`; these tests run the handler and its oracles
// against real transactions.
use crate::{
    discovery::{archived_block, block_time, handle_message, minter_link, output_verdict, sync_link},
    LabelledToken,
    note::LabelledNote,
    outputs::{DOM_SEP__PP_OUTPUT_RANDOMNESS, OUTPUT_MSG_TYPE_ID},
    test::{
        utils::{balance, DECIMALS, L, mint, NAME, SEED, setup, Setup, store_seed, SYMBOL},
    },
    validity::{VALIDITY_ANCHOR_CAPSULE, VALIDITY_PAYLOAD_CAPSULE},
};
use asp_registry::label_check::SPEND_WINDOW;
use aztec::{
    messages::{
        encryption::{aes128::AES128, message_encryption::MessageEncryption},
        logs::note::{encode_private_note_message, encode_private_note_message_with_msg_type_id},
        processing::{offchain::{MAX_OFFCHAIN_MESSAGES_PER_RECEIVE_CALL, OffchainMessage}, ResolvedTx},
    },
    note::note_interface::{NoteHash, NoteType},
    ephemeral::EphemeralArray,
    oracle::{capsules, message_processing::get_tx_effects, notes::notify_created_note},
    protocol::{
        abis::block_header::BlockHeader,
        address::{AztecAddress, EthAddress},
        blob_data::TxEffect,
        constants::ARCHIVE_HEIGHT,
        hash::{
            compute_note_hash_nonce, compute_siloed_note_hash, compute_siloed_nullifier, compute_unique_note_hash,
            poseidon2_hash_with_separator,
        },
        merkle_tree::{MembershipWitness, root::root_from_sibling_path},
        storage::map::derive_storage_slot_in_map,
        traits::{Empty, FromField, Hash, Packable, ToField},
    },
    test::helpers::txe_oracles::get_last_tx_effects,
    utils::WithHash,
};
use bridge_stub::BridgeStub;
use std::test::OracleMock;
use pp_hash::{
    link::{HUB_PORTAL_OF_SLOT, HUB_TEE_L2_RECIPIENT_SLOT, HUB_TEE_REGISTRY_SLOT, link_hash_v1},
    validity::{decode_validity_payload, OUTPUT_TAKEN, register_signer_content, validity_digest_v1},
    validity_da::{MAX_VALIDITY_PAYLOAD, VALIDITY_KIND_SCREENED},
};

/// Anvil's first key, as 128-bit halves `x` high, `x` low, `y` high, `y` low. Every local toolchain publishes its
/// private key, `d`, which `sign` uses.
global KEY: [Field; 4] = [
    0x8318535b54105d4a7aae60c08fc45f96, 0x87181b4fdfc625bd1a753fa7397fed75, 0x3547f11ca8696646f2f3acb08e31016a,
    0xfac23e630c5d11f59f61fef57b0d2aa5,
];
/// secp256k1's group order `n`, `n / 2` rounded down, the generator's `x`, and `x · d` mod `n`, as 64-bit limbs, most
/// significant first.
global ORDER: [u128; 4] = [0xffffffffffffffff, 0xfffffffffffffffe, 0xbaaedce6af48a03b, 0xbfd25e8cd0364141];
global HALF_ORDER: [u128; 4] = [0x7fffffffffffffff, 0xffffffffffffffff, 0x5d576e7357a4501d, 0xdfe92f46681b20a0];
global GX: [u128; 4] = [0x79be667ef9dcbbac, 0x55a06295ce870b07, 0x029bfcdb2dce28d9, 0x59f2815b16f81798];
global GX_D: [u128; 4] = [0x466a4381da2ba8ed, 0xb13d588cfd033a35, 0x9e1bd69a2328f9fc, 0xfa0ecf80b6ebbc94];
global LIMB: u128 = 0x10000000000000000;

/// `a + b` mod 2^256, and whether it carried past 2^256.
unconstrained fn add_limbs(a: [u128; 4], b: [u128; 4]) -> ([u128; 4], bool) {
    let mut out = [0; 4];
    let mut carry = 0;
    for j in 0..4 {
        let sum = a[3 - j] + b[3 - j] + carry;
        out[3 - j] = sum % LIMB;
        carry = sum / LIMB;
    }
    (out, carry != 0)
}

/// `a - b` mod 2^256.
unconstrained fn sub_limbs(a: [u128; 4], b: [u128; 4]) -> [u128; 4] {
    let mut out = [0; 4];
    let mut borrow = 0;
    for j in 0..4 {
        let taken = b[3 - j] + borrow;
        if a[3 - j] >= taken {
            out[3 - j] = a[3 - j] - taken;
            borrow = 0;
        } else {
            out[3 - j] = a[3 - j] + LIMB - taken;
            borrow = 1;
        }
    }
    out
}

unconstrained fn below(a: [u128; 4], b: [u128; 4]) -> bool {
    let mut decided = false;
    let mut less = false;
    for i in 0..4 {
        if !decided & (a[i] != b[i]) {
            decided = true;
            less = a[i] < b[i];
        }
    }
    less
}

unconstrained fn halves(x: [u128; 4]) -> [Field; 2] {
    [(x[0] * LIMB + x[1]) as Field, (x[2] * LIMB + x[3]) as Field]
}

/// `KEY`'s ECDSA signature of `digest` as `r`, `s` and `v`, with nonce 1, a test's shortcut: `r` is the generator's
/// `x` and `s` is `digest + r · d` mod `n`, made low as every S1 reader requires, which flips the nonce point and `v`.
unconstrained fn sign(digest: [u8; 32]) -> ([Field; 2], [Field; 2], Field) {
    let mut z = [0; 4];
    for i in 0..32 {
        z[i / 8] = z[i / 8] * 256 + digest[i] as u128;
    }
    if !below(z, ORDER) {
        z = sub_limbs(z, ORDER);
    }
    let (sum, carried) = add_limbs(z, GX_D);
    let mut s = if carried | !below(sum, ORDER) { sub_limbs(sum, ORDER) } else { sum };
    let mut v = 27;
    if below(HALF_ORDER, s) {
        s = sub_limbs(ORDER, s);
        v = 28;
    }
    (halves(GX), halves(s), v)
}

unconstrained fn registry() -> EthAddress {
    EthAddress::from_field(0x7e61)
}

unconstrained fn recipient() -> AztecAddress {
    AztecAddress::from_field(0x7e62)
}

unconstrained fn portal() -> EthAddress {
    EthAddress::from_field(0x7e63)
}

/// Gives the minter `registry()`, `recipient()` and `portal()` for the token, as a hub of a checked link holds them.
unconstrained fn link(s: Setup) {
    s.env.call_public(s.admin, BridgeStub::at(s.stub).set_tee(registry(), recipient()));
    s.env.call_public(s.admin, BridgeStub::at(s.stub).set_portal(s.token, portal()));
}

/// The link hash of `link`'s values with the token's portal `portal`, on the TXE's chain.
unconstrained fn link_hash(s: Setup, portal: EthAddress) -> [Field; 2] {
    let (stub, token) = (s.stub, s.token);
    s.env.utility_context(|context| {
        let header = context.block_header();
        link_hash_v1(header.chain_id(), header.version(), registry(), recipient(), stub, token, portal)
    })
}

/// The siloed hash of the transaction's `k`-th protected output, `value` of label `L` to `owner`.
unconstrained fn output_at(s: Setup, owner: AztecAddress, value: u128, k: Field) -> Field {
    let slot = LabelledToken::storage_layout().private_balances.slot;
    let randomness = poseidon2_hash_with_separator([SEED, k], DOM_SEP__PP_OUTPUT_RANDOMNESS);
    compute_siloed_note_hash(s.token, LabelledNote { label: L, value }.compute_note_hash(owner, slot, randomness))
}

unconstrained fn first_output(s: Setup, owner: AztecAddress, value: u128) -> Field {
    output_at(s, owner, value, 0)
}

#[test]
unconstrained fn discovery_under_a_hub_with_no_tee_stores_an_output_without_an_s1() {
    let s = setup();
    mint(s, s.user, 10, L);
    assert_eq(balance(s, s.user), 10);
}

#[test]
unconstrained fn discovery_under_a_linked_hub_drops_an_output_without_an_s1() {
    let s = setup();
    link(s);
    mint(s, s.user, 10, L);
    assert_eq(balance(s, s.user), 0);
}

/// The S1 of `kind` under the link with hash `link` and `KEY`, registered at `index`, anchored at `anchor`, requiring
/// `required` and listing `listed`. Signed by `KEY` when `signed`; otherwise it carries `r = s = 1`, canonical and no
/// signature under `KEY`.
unconstrained fn s1_payload(
    link: [Field; 2],
    kind: Field,
    anchor: Field,
    index: Field,
    required: Field,
    listed: Field,
    signed: bool,
) -> BoundedVec<Field, MAX_VALIDITY_PAYLOAD> {
    let s1 = |r: [Field; 2], sv: [Field; 2], v: Field| -> BoundedVec<Field, MAX_VALIDITY_PAYLOAD> {
        BoundedVec::from_array([
            link[0], link[1], anchor, kind, KEY[0], KEY[1], KEY[2], KEY[3], index, r[0], r[1], sv[0], sv[1], v, 1,
            required, 1, listed, 0,
        ])
    };
    let unsigned = ([0, 1], [0, 1], 27);
    let (r, sv, v) = if signed {
        sign(validity_digest_v1(decode_validity_payload(s1(unsigned.0, unsigned.1, unsigned.2)).unwrap()))
    } else {
        unsigned
    };
    s1(r, sv, v)
}

/// The latest block's number, hash and time.
unconstrained fn latest(s: Setup) -> (u32, Field, u64) {
    s.env.utility_context(|context| {
        let header = context.block_header();
        (header.block_number(), header.hash(), header.timestamp())
    })
}

/// Links the minter, registers `KEY` under `registry()` with `registered`, then mints 10 of `L` to the user in a
/// transaction whose S1, of the link with portal `portal`, anchored at the latest block, lists that output and requires
/// the nullifier the stub pushes. Signed by `KEY` when `signed`; otherwise it carries `r = s = 1`, canonical and no
/// signature under `KEY`.
unconstrained fn mint_under_s1(s: Setup, registered: AztecAddress, portal: EthAddress, signed: bool) {
    link(s);
    let index = s.env.send_l1_to_l2_message(register_signer_content(KEY), 0, registry(), registered);
    let nullifier = 0x5e1f;
    let required = compute_siloed_nullifier(s.stub, nullifier);
    let listed = first_output(s, s.user, 10);
    let (number, anchor, _) = latest(s);
    let payload = s1_payload(link_hash(s, portal), VALIDITY_KIND_SCREENED, anchor, index, required, listed, signed);
    let token = s.token;
    s.env.utility_context_at(token, |_| {
        capsules::store(token, VALIDITY_PAYLOAD_CAPSULE, payload, AztecAddress::zero());
        capsules::store(token, VALIDITY_ANCHOR_CAPSULE, number, AztecAddress::zero());
    });
    s.env.call_private(s.user, BridgeStub::at(s.stub).mint_with_validity(token, s.user, 10, L, nullifier));
}

#[test]
unconstrained fn discovery_under_a_linked_hub_takes_an_output_its_s1_vouches_for() {
    let s = setup();
    mint_under_s1(s, recipient(), portal(), true);
    assert_eq(balance(s, s.user), 10);
}

#[test]
unconstrained fn discovery_under_a_linked_hub_drops_an_output_whose_s1_signature_fails() {
    let s = setup();
    mint_under_s1(s, recipient(), portal(), false);
    assert_eq(balance(s, s.user), 0);
}

/// The registry registered `KEY` with another recipient than the hub's.
#[test]
unconstrained fn discovery_under_a_linked_hub_drops_an_output_whose_s1_key_is_registered_elsewhere() {
    let mut s = setup();
    let elsewhere = s.env.create_light_account();
    mint_under_s1(s, elsewhere, portal(), true);
    assert_eq(balance(s, s.user), 0);
}

/// The S1 is signed for the link of another portal than the one the hub holds for this token.
#[test]
unconstrained fn discovery_under_a_linked_hub_drops_an_output_whose_s1_names_another_portal() {
    let s = setup();
    mint_under_s1(s, recipient(), EthAddress::from_field(0x7e64), true);
    assert_eq(balance(s, s.user), 0);
}

/// The last transaction as the PXE resolves the one whose log it serves, landed in the latest block, and the siloed
/// hash of its first output, `mint_under_s1`'s.
unconstrained fn landed_output(s: Setup) -> (ResolvedTx, Field) {
    let effects = get_last_tx_effects();
    let (number, hash, _) = latest(s);
    let tx = ResolvedTx {
        tx_hash: effects.tx_hash,
        unique_note_hashes_in_tx: effects.note_hashes,
        first_nullifier_in_tx: effects.nullifiers.get(0),
        block_number: number,
        block_hash: hash,
    };
    (tx, first_output(s, s.user, 10))
}

/// A node that returns no effect of the output's resolved transaction fails the sync, which the next sync retries.
#[test(should_fail_with = "pp discovery: the node returned no effect of a resolved transaction")]
unconstrained fn discovery_fails_the_sync_when_the_node_returns_no_effect_of_a_resolved_transaction() {
    let s = setup();
    mint_under_s1(s, recipient(), portal(), true);
    let (tx, siloed) = landed_output(s);
    let token = s.token;
    s.env.utility_context_at(token, |context| {
        let header = context.block_header();
        let link = minter_link(header, token).unwrap();
        let _ = OracleMock::mock("aztec_utl_getTxEffect").returns(Option::<TxEffect>::none());
        let _ = output_verdict(token, header, link, tx, siloed);
    });
}

/// The same output is taken when the node returns its transaction's effect. The TXE serves the effect to a test
/// through the batch oracle only, so the single read answers with what that one returns.
#[test]
unconstrained fn discovery_takes_that_output_once_the_node_returns_its_effect() {
    let s = setup();
    mint_under_s1(s, recipient(), portal(), true);
    let (tx, siloed) = landed_output(s);
    let token = s.token;
    let verdict = s.env.utility_context_at(token, |context| {
        let header = context.block_header();
        let link = minter_link(header, token).unwrap();
        let effect = get_tx_effects(EphemeralArray::from_array([tx.tx_hash])).get(0);
        assert(effect.is_some());
        let _ = OracleMock::mock("aztec_utl_getTxEffect").returns(effect);
        output_verdict(token, header, link, tx, siloed)
    });
    assert_eq(verdict, OUTPUT_TAKEN);
}

/// Links the minter and registers `KEY` with `recipient()` under `registry()`; returns the registration's index.
unconstrained fn register_and_link(s: Setup) -> Field {
    link(s);
    s.env.send_l1_to_l2_message(register_signer_content(KEY), 0, registry(), recipient())
}

/// Mints `value` of `L` to the user in a transaction whose S1 of `kind`, signed by `KEY` at `index` and anchored at
/// block `number` with hash `anchor`, lists that output and requires the nullifier the stub pushes.
unconstrained fn mint_with_s1(s: Setup, index: Field, kind: Field, number: u32, anchor: Field, value: u128) {
    let nullifier = 0x5e1f + value as Field;
    let required = compute_siloed_nullifier(s.stub, nullifier);
    let link = link_hash(s, portal());
    let payload = s1_payload(link, kind, anchor, index, required, first_output(s, s.user, value), true);
    let token = s.token;
    s.env.utility_context_at(token, |_| {
        capsules::store(token, VALIDITY_PAYLOAD_CAPSULE, payload, AztecAddress::zero());
        capsules::store(token, VALIDITY_ANCHOR_CAPSULE, number, AztecAddress::zero());
    });
    s.env.call_private(s.user, BridgeStub::at(s.stub).mint_with_validity(token, s.user, value, L, nullifier));
}

/// The window's bound is inclusive: a screened S1's transaction may land exactly `SPEND_WINDOW` after its anchor.
#[test]
unconstrained fn discovery_under_a_linked_hub_takes_a_screened_output_landed_at_its_window_end() {
    let s = setup();
    let index = register_and_link(s);
    let (number, anchor, at) = latest(s);
    s.env.set_next_block_timestamp(at + SPEND_WINDOW);
    mint_with_s1(s, index, VALIDITY_KIND_SCREENED, number, anchor, 10);
    assert_eq(balance(s, s.user), 10);
}

#[test]
unconstrained fn discovery_under_a_linked_hub_drops_a_screened_output_landed_after_its_window() {
    let s = setup();
    let index = register_and_link(s);
    let (number, anchor, at) = latest(s);
    s.env.set_next_block_timestamp(at + SPEND_WINDOW + 1);
    mint_with_s1(s, index, VALIDITY_KIND_SCREENED, number, anchor, 10);
    assert_eq(balance(s, s.user), 0);
}

/// The first sync after the S1's window, at a later block, stores the output: discovery judges it by the time of the
/// block it landed in.
#[test]
unconstrained fn discovery_under_a_linked_hub_judges_an_output_by_its_landing_block_when_synced_after_its_window() {
    let s = setup();
    let index = register_and_link(s);
    let (number, anchor, at) = latest(s);
    s.env.set_next_block_timestamp(at + SPEND_WINDOW);
    mint_with_s1(s, index, VALIDITY_KIND_SCREENED, number, anchor, 10);
    s.env.mine_block_at(at + SPEND_WINDOW + 100);
    assert(latest(s).2 > at + SPEND_WINDOW);
    assert_eq(balance(s, s.user), 10);
}

/// Mints `a` then `b` of `L` to the user in one transaction whose S1 lists only its `k`-th output.
unconstrained fn mint_two_listing(s: Setup, index: Field, k: Field, a: u128, b: u128) {
    let (number, anchor, _) = latest(s);
    let nullifier = 0x5e1f + a as Field;
    let required = compute_siloed_nullifier(s.stub, nullifier);
    let listed = output_at(s, s.user, if k == 0 { a } else { b }, k);
    let payload = s1_payload(link_hash(s, portal()), VALIDITY_KIND_SCREENED, anchor, index, required, listed, true);
    let token = s.token;
    s.env.utility_context_at(token, |_| {
        capsules::store(token, VALIDITY_PAYLOAD_CAPSULE, payload, AztecAddress::zero());
        capsules::store(token, VALIDITY_ANCHOR_CAPSULE, number, AztecAddress::zero());
    });
    s.env.call_private(s.user, BridgeStub::at(s.stub).mint_two_with_validity(token, s.user, a, b, L, nullifier));
}

/// Two outputs to the user in one transaction whose S1 lists one of them: that one is stored and the other dropped,
/// whichever comes first.
#[test]
unconstrained fn discovery_under_a_linked_hub_stores_only_the_listed_output_of_two_in_a_transaction() {
    let s = setup();
    let index = register_and_link(s);
    mint_two_listing(s, index, 0, 10, 20);
    assert_eq(balance(s, s.user), 10);
    mint_two_listing(s, index, 1, 30, 40);
    assert_eq(balance(s, s.user), 50);
}

/// Only a screened S1 expires: a ragequit's (kind 2) and a claims S1 (kind 3) are taken whenever they land.
#[test]
unconstrained fn discovery_under_a_linked_hub_takes_ragequit_and_claims_outputs_landed_past_a_window() {
    let s = setup();
    let index = register_and_link(s);
    let (number, anchor, at) = latest(s);
    s.env.set_next_block_timestamp(at + SPEND_WINDOW + 1);
    mint_with_s1(s, index, VALIDITY_KIND_SCREENED + 1, number, anchor, 10);
    s.env.set_next_block_timestamp(at + 2 * SPEND_WINDOW);
    mint_with_s1(s, index, VALIDITY_KIND_SCREENED + 2, number, anchor, 20);
    assert_eq(balance(s, s.user), 30);
}

/// A transaction of the token's own that writes `note` to `s.user` in `private_balances`, as an output's note is
/// written; returns the transaction's hash.
unconstrained fn land_note(s: Setup, note: LabelledNote, randomness: Field) -> Field {
    let owner = s.user;
    let slot = LabelledToken::storage_layout().private_balances.slot;
    s.env.private_context_at(s.token, |context| {
        let hash = note.compute_note_hash(owner, slot, randomness);
        let counter = context.get_side_effect_counter();
        notify_created_note(owner, slot, randomness, LabelledNote::get_id(), note.pack(), hash, counter);
        context.push_note_hash(hash);
    });
    get_last_tx_effects().tx_hash
}

/// Hands `s.user`'s wallet `plaintext`, encrypted to it as the token's, as an offchain message of `tx_hash`.
unconstrained fn receive<let N: u32>(s: Setup, tx_hash: Field, plaintext: [Field; N]) {
    let (owner, token) = (s.user, s.token);
    let ciphertext = s.env.private_context(|_| AES128::encrypt(plaintext, owner, token));
    let mut batch: BoundedVec<OffchainMessage, MAX_OFFCHAIN_MESSAGES_PER_RECEIVE_CALL> = BoundedVec::new();
    batch.push(
        OffchainMessage {
            ciphertext: BoundedVec::from_array(ciphertext),
            recipient: owner,
            tx_hash: Option::some(tx_hash),
            anchor_block_timestamp: s.env.last_block_timestamp(),
        },
    );
    s.env.execute_utility(LabelledToken::at(token).offchain_receive(batch));
}

/// A standard note message names the token's slot, its note type and a note its transaction holds, and stores nothing;
/// the same note as an output message is stored. Onchain and offchain messages reach the same message processing.
#[test]
unconstrained fn discovery_stores_nothing_from_a_standard_note_message() {
    let s = setup();
    let slot = LabelledToken::storage_layout().private_balances.slot;
    let note = LabelledNote { label: L, value: 5 };
    let tx = land_note(s, note, 0x51);
    receive(s, tx, encode_private_note_message(note, s.user, slot, 0x51));
    assert_eq(balance(s, s.user), 0);
    let tx = land_note(s, note, 0x52);
    receive(s, tx, encode_private_note_message_with_msg_type_id(OUTPUT_MSG_TYPE_ID, note, s.user, slot, 0x52));
    assert_eq(balance(s, s.user), 5);
}

/// A partial note's completion reaches only sync's compute functions, and each returns none for a `LabelledNote` in
/// `private_balances`, which the generated ones would store. Checked directly: TXE drops a test's public logs, and only
/// a token function could emit a completion at the token's address.
#[test]
unconstrained fn discovery_compute_functions_return_none_for_a_balance_note() {
    let (owner, token) = (AztecAddress::from_field(0x0a), AztecAddress::from_field(0x0b));
    let packed = BoundedVec::from_array(LabelledNote { label: L, value: 5 }.pack());
    let (slot, id) = (LabelledToken::storage_layout().private_balances.slot, LabelledNote::get_id());
    assert(LabelledToken::_compute_note_hash(packed, owner, slot, id, token, 0x53).is_none());
    assert(LabelledToken::_compute_note_nullifier(0x1, packed, owner, slot, id, token, 0x53).is_none());
    assert(LabelledToken::_compute_note_hash_and_nullifier(packed, owner, slot, id, token, 0x53, 0x2).is_none());
}

/// A token whose minter is a stub that holds nothing: no TEE registry, no recipient, no portal.
unconstrained fn token_of_a_bare_minter(s: &mut Setup) -> (AztecAddress, AztecAddress) {
    let bare = s.env.deploy("@bridge_stub/BridgeStub").without_initializer();
    let token = s.env.deploy("LabelledToken").with_public_initializer(
        s.admin,
        LabelledToken::interface().constructor(NAME, SYMBOL, DECIMALS, bare, s.registry),
    );
    store_seed(s.env, token, SEED);
    (bare, token)
}

#[test(should_fail_with = "pp discovery: the token's minter is not a pp hub: it holds no TEE registry")]
unconstrained fn discovery_fails_the_sync_under_a_minter_that_is_not_a_hub() {
    let mut s = setup();
    let (bare, token) = token_of_a_bare_minter(&mut s);
    s.env.call_private(s.user, BridgeStub::at(bare).mint(token, s.user, 10, L));
    let _ = s.env.execute_utility(LabelledToken::at(token).balance_of_private(s.user));
}

#[test(should_fail_with = "pp discovery: the token's minter is not a pp hub: it holds no TEE L2 recipient")]
unconstrained fn discovery_fails_the_sync_under_a_minter_that_holds_a_registry_alone() {
    let mut s = setup();
    let (bare, token) = token_of_a_bare_minter(&mut s);
    s.env.public_context_at(bare, |context| context.storage_write(HUB_TEE_REGISTRY_SLOT, WithHash::new(registry())));
    s.env.call_private(s.user, BridgeStub::at(bare).mint(token, s.user, 10, L));
    let _ = s.env.execute_utility(LabelledToken::at(token).balance_of_private(s.user));
}

/// Gives the minter `tee_registry` and `tee_l2_recipient`, and no portal, mints an output and syncs.
unconstrained fn sync_under_tee(s: Setup, tee_registry: EthAddress, tee_l2_recipient: AztecAddress) {
    s.env.call_public(s.admin, BridgeStub::at(s.stub).set_tee(tee_registry, tee_l2_recipient));
    mint(s, s.user, 10, L);
    let _ = balance(s, s.user);
}

#[test(should_fail_with = "pp discovery: the token's minter names a TEE registry or recipient without the other")]
unconstrained fn discovery_fails_the_sync_under_a_minter_with_a_registry_and_no_recipient() {
    let s = setup();
    sync_under_tee(s, registry(), AztecAddress::zero());
}

#[test(should_fail_with = "pp discovery: the token's minter names a TEE registry or recipient without the other")]
unconstrained fn discovery_fails_the_sync_under_a_minter_with_a_recipient_and_no_registry() {
    let s = setup();
    sync_under_tee(s, EthAddress::zero(), recipient());
}

#[test(should_fail_with = "pp discovery: the token's minter holds no portal for it")]
unconstrained fn discovery_fails_the_sync_under_a_linked_minter_with_no_portal_for_the_token() {
    let s = setup();
    sync_under_tee(s, registry(), recipient());
}

/// Reads the linked minter's link while the node serves `served` for the fields at `slot` of `address`.
unconstrained fn minter_link_served<let N: u32>(s: Setup, address: AztecAddress, slot: Field, served: [Field; N]) {
    link(s);
    let token = s.token;
    s.env.utility_context_at(token, |context| {
        let header = context.block_header();
        let _ = OracleMock::mock("aztec_utl_getFromPublicStorage")
            .with_params((header.hash(), address.to_field(), slot, N))
            .returns(served);
        let _ = minter_link(header, token);
    });
}

/// The node serves zero for a linked hub's registry: zero means a hub with no TEE only beside the hash of zero.
#[test(should_fail_with = "pp discovery: a public value the node served does not match its hash")]
unconstrained fn minter_reads_fail_on_a_served_registry_that_does_not_match_its_hash() {
    let s = setup();
    minter_link_served(s, s.stub, HUB_TEE_REGISTRY_SLOT, [0]);
}

#[test(should_fail_with = "pp discovery: a public value the node served does not match its hash")]
unconstrained fn minter_reads_fail_on_a_served_recipient_that_does_not_match_its_hash() {
    let s = setup();
    minter_link_served(s, s.stub, HUB_TEE_L2_RECIPIENT_SLOT, [0]);
}

#[test(should_fail_with = "pp discovery: a public value the node served does not match its hash")]
unconstrained fn minter_reads_fail_on_a_served_portal_that_does_not_match_its_hash() {
    let s = setup();
    minter_link_served(s, s.stub, derive_storage_slot_in_map(HUB_PORTAL_OF_SLOT, s.token), [0x7e64]);
}

/// Another minter, served for the token's config.
#[test(should_fail_with = "pp discovery: a public value the node served does not match its hash")]
unconstrained fn minter_reads_fail_on_a_served_config_that_does_not_match_its_hash() {
    let s = setup();
    let slot = LabelledToken::storage_layout().config.slot;
    minter_link_served(s, s.token, slot, [0x7e65, s.registry.to_field()]);
}

/// A sync reads the minter once: a second message of the same frame reuses the link though every storage read would
/// now be wrong, and a later frame reads the minter again.
#[test]
unconstrained fn minter_reads_run_once_per_frame() {
    let s = setup();
    link(s);
    let token = s.token;
    let linked = s.env.utility_context_at(token, |context| {
        let header = context.block_header();
        let first = sync_link(header, token);
        let garbage = OracleMock::mock("aztec_utl_getFromPublicStorage").returns([0x7e66]);
        assert_eq(sync_link(header, token), first);
        assert_eq(garbage.times_called(), 0);
        garbage.clear();
        first
    });
    assert(linked.is_some());
    s.env.call_public(s.admin, BridgeStub::at(s.stub).set_tee(EthAddress::zero(), AztecAddress::zero()));
    s.env.utility_context_at(token, |context| assert(sync_link(context.block_header(), token).is_none()));
}

/// An output message delivered under the user's scope that names another account of the same wallet, with a note hash
/// the transaction carries. A sync of the user alone cannot read that account's nullifier key; the TXE holds every
/// account in scope, so the test sees the skip as the handler not reaching discovery at all: the token's minter
/// holds no link, so reading it would fail.
#[test]
unconstrained fn discovery_skips_an_output_message_naming_another_owner() {
    let mut s = setup();
    let (_, token) = token_of_a_bare_minter(&mut s);
    let slot = LabelledToken::storage_layout().private_balances.slot;
    let note = LabelledNote { label: L, value: 5 };
    let first_nullifier = 0x7e64;
    let siloed = compute_siloed_note_hash(token, note.compute_note_hash(s.admin, slot, 0x7e65));
    let mut content = BoundedVec::new();
    content.push(s.admin.to_field());
    content.push(slot);
    content.push(0x7e65);
    content.extend_from_array(note.pack());
    let tx = ResolvedTx {
        tx_hash: 0x7e66,
        unique_note_hashes_in_tx: BoundedVec::from_array([
            compute_unique_note_hash(compute_note_hash_nonce(first_nullifier, 0), siloed),
        ]),
        first_nullifier_in_tx: first_nullifier,
        block_number: 1,
        block_hash: 0,
    };
    s.env.utility_context_at(token, |_| {
        handle_message(token, OUTPUT_MSG_TYPE_ID, LabelledNote::get_id() as u64, content, tx, s.user);
    });
}

// The archive and header reads under mocked oracles: a read that cannot be checked fails, never drops or takes.

/// A sibling path, distinct at every level.
unconstrained fn archive_path() -> [Field; ARCHIVE_HEIGHT] {
    let mut path = [0; ARCHIVE_HEIGHT];
    for i in 0..ARCHIVE_HEIGHT {
        path[i] = 0x5000 + i as Field;
    }
    path
}

/// A synced header whose archive has filled leaves `0..filled` and holds `leaf` at index 7 under `archive_path`.
unconstrained fn synced_header(leaf: Field, filled: Field) -> BlockHeader {
    let mut header = BlockHeader::empty();
    header.last_archive.root = root_from_sibling_path(leaf, 7, archive_path());
    header.last_archive.next_available_leaf_index = filled;
    header
}

/// Block 7's header, at time `timestamp`.
unconstrained fn header_at(timestamp: u64) -> BlockHeader {
    let mut header = BlockHeader::empty();
    header.global_variables.block_number = 7;
    header.global_variables.timestamp = timestamp;
    header
}

/// Answers every archive read with a witness at `index` under `archive_path`.
unconstrained fn mock_witness(index: Field) {
    let _ = OracleMock::mock("aztec_utl_getBlockHashMembershipWitness").returns(Option::some(
        MembershipWitness { leaf_index: index, sibling_path: archive_path() },
    ));
}

#[test]
unconstrained fn chain_reads_take_a_witness_that_folds_and_a_header_that_hashes_to_its_block() {
    mock_witness(7);
    let _ = OracleMock::mock("aztec_utl_getBlockHeader").returns(header_at(1234));
    assert_eq(archived_block(synced_header(0xb10c, 8), 0xb10c), Option::some(7));
    assert_eq(block_time(7, header_at(1234).hash()), 1234);
}

#[test]
unconstrained fn chain_reads_find_no_block_with_a_zero_hash() {
    mock_witness(7);
    assert(archived_block(synced_header(0, 8), 0).is_none());
}

#[test(should_fail_with = "pp discovery: the archive witness of a block does not fold to the synced archive")]
unconstrained fn chain_reads_fail_on_an_archive_witness_that_does_not_fold() {
    mock_witness(8);
    let _ = archived_block(synced_header(0xb10c, 9), 0xb10c);
}

#[test(should_fail_with = "pp discovery: the archive witness of a block does not fold to the synced archive")]
unconstrained fn chain_reads_fail_on_an_archive_witness_past_the_last_filled_leaf() {
    mock_witness(7);
    let _ = archived_block(synced_header(0xb10c, 7), 0xb10c);
}

#[test(should_fail_with = "pp discovery: a block header does not hash to its block's hash")]
unconstrained fn chain_reads_fail_on_a_header_of_another_block() {
    let _ = OracleMock::mock("aztec_utl_getBlockHeader").returns(header_at(1234));
    let _ = block_time(7, header_at(999).hash());
}
