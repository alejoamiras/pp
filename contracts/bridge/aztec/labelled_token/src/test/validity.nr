use crate::{
    LabelledToken,
    test::utils::{setup, Setup},
    validity::{publish_validity, VALIDITY_ANCHOR_CAPSULE, VALIDITY_PAYLOAD_CAPSULE},
};
use asp_registry::label_check::SPEND_WINDOW;
use aztec::{
    oracle::capsules,
    protocol::{address::AztecAddress, hash::compute_siloed_private_log_first_field, traits::Hash},
    test::helpers::txe_oracles::get_last_tx_effects,
};
use pp_hash::validity_da::{
    MAX_VALIDITY_PAYLOAD, VALIDITY_ANCHOR_INDEX, VALIDITY_DA_TAG_V1, VALIDITY_FIELDS_PER_LOG, VALIDITY_KIND_INDEX,
    VALIDITY_KIND_SCREENED, validity_chunk, validity_chunk_count, validity_header,
};

unconstrained fn store_payload(s: Setup, payload: BoundedVec<Field, MAX_VALIDITY_PAYLOAD>) {
    let token = s.token;
    s.env.utility_context_at(token, |_| capsules::store(token, VALIDITY_PAYLOAD_CAPSULE, payload, AztecAddress::zero()));
}

unconstrained fn store_anchor(s: Setup, block_number: u32) {
    let token = s.token;
    s.env.utility_context_at(token, |_| capsules::store(token, VALIDITY_ANCHOR_CAPSULE, block_number, AztecAddress::zero()));
}

/// The latest block's number and hash: the anchor the next transaction proves at.
unconstrained fn latest(s: Setup) -> (u32, Field) {
    s.env.utility_context(|context| {
        let header = context.block_header();
        (header.block_number(), header.hash())
    })
}

/// `len` fields, `anchor` at the S1 anchor's place.
unconstrained fn payload_of_len(len: u32, anchor: Field) -> BoundedVec<Field, MAX_VALIDITY_PAYLOAD> {
    let mut payload = BoundedVec::new();
    for i in 0..len {
        payload.push(if i == VALIDITY_ANCHOR_INDEX { anchor } else { 0x5e1 + i as Field });
    }
    payload
}

/// A payload of `len` fields anchored at the next transaction's anchor, with that anchor's number stored.
unconstrained fn anchored(s: Setup, len: u32) -> BoundedVec<Field, MAX_VALIDITY_PAYLOAD> {
    let (number, hash) = latest(s);
    store_anchor(s, number);
    payload_of_len(len, hash)
}

/// Publishes `payload`, then checks the last transaction's private logs under the token's S1 tag are exactly its
/// header and chunks, in order and with their exact lengths.
unconstrained fn assert_published(s: Setup, payload: BoundedVec<Field, MAX_VALIDITY_PAYLOAD>) {
    store_payload(s, payload);
    s.env.call_private(s.user, LabelledToken::at(s.token).emit_validity());
    let tag = compute_siloed_private_log_first_field(s.token, VALIDITY_DA_TAG_V1);
    let logs = get_last_tx_effects().private_logs;
    let mut under: BoundedVec<u32, 64> = BoundedVec::new();
    for i in 0..logs.len() {
        if logs.get(i).get(0) == tag {
            under.push(i);
        }
    }
    let count = validity_chunk_count(payload);
    assert_eq(under.len(), 1 + count, "S1 log count");
    let header = logs.get(under.get(0));
    let want = validity_header(payload);
    assert_eq(header.len(), 1 + want.len());
    for k in 0..want.len() {
        assert_eq(header.get(1 + k), want[k]);
    }
    for c in 0..count {
        let log = logs.get(under.get(1 + c));
        let chunk = validity_chunk(payload, c);
        assert_eq(log.len(), 1 + chunk.len());
        for j in 0..chunk.len() {
            assert_eq(log.get(1 + j), chunk.get(j));
        }
    }
}

#[test]
unconstrained fn emit_validity_publishes_one_short_chunk() {
    let s = setup();
    assert_published(s, anchored(s, 14));
}

// Exactly one full chunk, then one field over it: the boundary of `validityLogsV1`'s split.
#[test]
unconstrained fn emit_validity_splits_at_chunk_boundary() {
    let s = setup();
    assert_published(s, anchored(s, VALIDITY_FIELDS_PER_LOG));
    assert_published(s, anchored(s, VALIDITY_FIELDS_PER_LOG + 1));
}

// The largest payload is the call's whole log budget: a header and 15 chunks.
#[test]
unconstrained fn emit_validity_publishes_largest_payload() {
    let s = setup();
    assert_published(s, anchored(s, MAX_VALIDITY_PAYLOAD));
}

// Proving without an S1 fails rather than publish a transaction whose outputs no S1 lists.
#[test(should_fail_with = "no validity payload")]
unconstrained fn emit_validity_failure_without_payload() {
    let s = setup();
    s.env.call_private(s.user, LabelledToken::at(s.token).emit_validity());
}

#[test(should_fail_with = "empty validity payload")]
unconstrained fn emit_validity_failure_empty_payload() {
    let s = setup();
    store_payload(s, BoundedVec::new());
    s.env.call_private(s.user, LabelledToken::at(s.token).emit_validity());
}


// The usual case: the S1 is anchored at the block the transaction proves at.
#[test]
unconstrained fn emit_validity_publishes_s1_anchored_at_transaction_anchor() {
    let s = setup();
    assert_published(s, anchored(s, 14));
}

// An S1 simulated at an earlier block of the same chain: the wallet's anchor moved on before it proved.
#[test]
unconstrained fn emit_validity_publishes_s1_anchored_before_transaction_anchor() {
    let s = setup();
    let (number, hash) = latest(s);
    s.env.mine_block();
    s.env.mine_block();
    store_anchor(s, number);
    assert_published(s, payload_of_len(14, hash));
}

// The latest block an S1 can anchor at below the transaction's anchor: the last its archive holds.
#[test]
unconstrained fn emit_validity_publishes_s1_anchored_one_block_before_transaction_anchor() {
    let s = setup();
    let (number, hash) = latest(s);
    s.env.mine_block();
    store_anchor(s, number);
    assert_published(s, payload_of_len(14, hash));
}

#[test(should_fail_with = "no validity anchor")]
unconstrained fn emit_validity_failure_without_anchor() {
    let s = setup();
    let (_, hash) = latest(s);
    store_payload(s, payload_of_len(14, hash));
    s.env.call_private(s.user, LabelledToken::at(s.token).emit_validity());
}

#[test(should_fail_with = "S1 anchor not in this transaction's archive")]
unconstrained fn emit_validity_failure_anchor_hash_of_no_block() {
    let s = setup();
    let (number, _) = latest(s);
    store_anchor(s, number);
    store_payload(s, payload_of_len(14, 0xbad));
    s.env.call_private(s.user, LabelledToken::at(s.token).emit_validity());
}

// The number names a block of the archive, but the payload carries a later block's hash.
#[test(should_fail_with = "S1 anchor not in this transaction's archive")]
unconstrained fn emit_validity_failure_anchor_hash_of_another_block() {
    let s = setup();
    let (number, _) = latest(s);
    s.env.mine_block();
    let (_, later) = latest(s);
    s.env.mine_block();
    store_anchor(s, number);
    store_payload(s, payload_of_len(14, later));
    s.env.call_private(s.user, LabelledToken::at(s.token).emit_validity());
}

#[test(should_fail_with = "Last archive block number is smaller than the block number we want to prove against")]
unconstrained fn emit_validity_failure_anchor_after_transaction_anchor() {
    let s = setup();
    let (number, hash) = latest(s);
    store_anchor(s, number + 1);
    store_payload(s, payload_of_len(14, hash));
    s.env.call_private(s.user, LabelledToken::at(s.token).emit_validity());
}

#[test(should_fail_with = "Attempted to read past end of BoundedVec")]
unconstrained fn emit_validity_failure_payload_ends_before_anchor() {
    let s = setup();
    let (number, hash) = latest(s);
    store_anchor(s, number);
    store_payload(s, payload_of_len(VALIDITY_ANCHOR_INDEX, hash));
    s.env.call_private(s.user, LabelledToken::at(s.token).emit_validity());
}

#[test(should_fail_with = "Attempted to read past end of BoundedVec")]
unconstrained fn emit_validity_failure_payload_ends_before_kind() {
    let s = setup();
    let (number, hash) = latest(s);
    store_anchor(s, number);
    store_payload(s, payload_of_len(VALIDITY_KIND_INDEX, hash));
    s.env.call_private(s.user, LabelledToken::at(s.token).emit_validity());
}

/// The latest block's number, hash and timestamp.
unconstrained fn latest_at(s: Setup) -> (u32, Field, u64) {
    s.env.utility_context(|context| {
        let header = context.block_header();
        (header.block_number(), header.hash(), header.timestamp())
    })
}

/// A 14-field payload of kind `kind` anchored at block `number` with hash `hash`, with that number stored.
unconstrained fn of_kind(s: Setup, kind: Field, number: u32, hash: Field) -> BoundedVec<Field, MAX_VALIDITY_PAYLOAD> {
    store_anchor(s, number);
    let mut payload = payload_of_len(14, hash);
    payload.set(VALIDITY_KIND_INDEX, kind);
    payload
}

/// The expiration of a transaction at the latest block that publishes `payload` and sets nothing else, through the
/// code `emit_validity` runs.
unconstrained fn expiration_publishing(s: Setup, payload: BoundedVec<Field, MAX_VALIDITY_PAYLOAD>) -> u64 {
    store_payload(s, payload);
    let token = s.token;
    s.env.private_context_at(token, |context| {
        publish_validity(context, token);
        context.finish().expiration_timestamp
    })
}

/// The expiration of a transaction at the latest block that sets none.
unconstrained fn unbounded(s: Setup) -> u64 {
    s.env.private_context_at(s.token, |context| context.finish().expiration_timestamp)
}

// A later spend of a screened S1's outputs requires its transaction to have landed within `SPEND_WINDOW` of the S1's
// anchor, so the transaction expires then: one whose S1 is anchored more than a window before its own anchor cannot
// land at all.
#[test]
unconstrained fn screened_s1_expires_window_after_its_anchor() {
    let s = setup();
    let (number, hash, at) = latest_at(s);
    s.env.mine_block_at(at + SPEND_WINDOW + 1);
    let expiration = expiration_publishing(s, of_kind(s, VALIDITY_KIND_SCREENED, number, hash));
    assert_eq(expiration, at + SPEND_WINDOW);
    assert(expiration < s.env.last_block_timestamp(), "expires before its own anchor");
}

#[test]
unconstrained fn screened_s1_at_transaction_anchor_expires_window_after_it() {
    let s = setup();
    let (number, hash, at) = latest_at(s);
    assert_eq(expiration_publishing(s, of_kind(s, VALIDITY_KIND_SCREENED, number, hash)), at + SPEND_WINDOW);
}

// The window only lowers the transaction's expiration: an earlier one stays.
#[test]
unconstrained fn screened_s1_keeps_an_earlier_expiration() {
    let s = setup();
    let (number, hash, at) = latest_at(s);
    store_payload(s, of_kind(s, VALIDITY_KIND_SCREENED, number, hash));
    let token = s.token;
    let expiration = s.env.private_context_at(token, |context| {
        context.set_expiration_timestamp(at + 1);
        publish_validity(context, token);
        context.finish().expiration_timestamp
    });
    assert_eq(expiration, at + 1);
}

// Only a screened S1 expires: a ragequit's or a claims S1 (words 2 and 3) leaves the transaction's expiration as it was.
#[test]
unconstrained fn ragequit_and_claims_s1s_set_no_expiration() {
    let s = setup();
    let (number, hash, at) = latest_at(s);
    s.env.mine_block_at(at + SPEND_WINDOW + 1);
    let none = unbounded(s);
    assert_eq(expiration_publishing(s, of_kind(s, 2, number, hash)), none);
    assert_eq(expiration_publishing(s, of_kind(s, 3, number, hash)), none);
}
