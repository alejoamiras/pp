use crate::{LabelledToken, test::utils::{setup, Setup}, validity::VALIDITY_PAYLOAD_CAPSULE};
use aztec::{
    oracle::capsules,
    protocol::{address::AztecAddress, hash::compute_siloed_private_log_first_field},
    test::helpers::txe_oracles::get_last_tx_effects,
};
use pp_hash::validity_da::{
    MAX_VALIDITY_PAYLOAD, VALIDITY_DA_TAG_V1, VALIDITY_FIELDS_PER_LOG, validity_chunk, validity_chunk_count,
    validity_header,
};

unconstrained fn store_payload(s: Setup, payload: BoundedVec<Field, MAX_VALIDITY_PAYLOAD>) {
    let token = s.token;
    s.env.utility_context_at(token, |_| capsules::store(token, VALIDITY_PAYLOAD_CAPSULE, payload, AztecAddress::zero()));
}

unconstrained fn payload_of_len(len: u32) -> BoundedVec<Field, MAX_VALIDITY_PAYLOAD> {
    let mut payload = BoundedVec::new();
    for i in 0..len {
        payload.push(0x5e1 + i as Field);
    }
    payload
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
    assert_published(setup(), payload_of_len(14));
}

// Exactly one full chunk, then one field over it: the boundary of `validityLogsV1`'s split.
#[test]
unconstrained fn emit_validity_splits_at_chunk_boundary() {
    let s = setup();
    assert_published(s, payload_of_len(VALIDITY_FIELDS_PER_LOG));
    assert_published(s, payload_of_len(VALIDITY_FIELDS_PER_LOG + 1));
}

// The largest payload is the call's whole log budget: a header and 15 chunks.
#[test]
unconstrained fn emit_validity_publishes_largest_payload() {
    assert_published(setup(), payload_of_len(MAX_VALIDITY_PAYLOAD));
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
