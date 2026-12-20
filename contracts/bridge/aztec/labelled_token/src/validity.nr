use aztec::{
    context::PrivateContext,
    oracle::capsules,
    protocol::{address::AztecAddress, hash::sha256_to_field, traits::Hash},
};
use asp_registry::label_check::SPEND_WINDOW;
use pp_hash::validity_da::{
    MAX_VALIDITY_CHUNKS, MAX_VALIDITY_PAYLOAD, VALIDITY_ANCHOR_INDEX, VALIDITY_DA_TAG_V1, VALIDITY_KIND_INDEX,
    VALIDITY_KIND_SCREENED, validity_chunk, validity_chunk_count, validity_header,
};

/// Capsule slot, unscoped, of the S1 payload `emit_validity` publishes: `encodeValidityPayloadV1`'s fields as a
/// `BoundedVec<Field, MAX_VALIDITY_PAYLOAD>`.
pub global VALIDITY_PAYLOAD_CAPSULE: Field = sha256_to_field("PP_LABELLED_TOKEN::VALIDITY_PAYLOAD".as_bytes());

/// The capsule's payload, if the client left one. A client simulates without `emit_validity`, since no S1 exists
/// before simulation, so a proof that reaches it without one has lost its S1. The client passes the payload with the
/// transaction, so it lives for that execution only; the token never stores it.
pub unconstrained fn load_validity_payload(token: AztecAddress) -> Option<BoundedVec<Field, MAX_VALIDITY_PAYLOAD>> {
    capsules::load(token, VALIDITY_PAYLOAD_CAPSULE, AztecAddress::zero())
}

/// Capsule slot, unscoped, of the S1 anchor's block number (a `u32`). `emit_validity` proves that block's header hash
/// equals the payload's `anchorBlockHash`, so the number is only a hint.
pub global VALIDITY_ANCHOR_CAPSULE: Field = sha256_to_field("PP_LABELLED_TOKEN::VALIDITY_ANCHOR".as_bytes());

/// The S1 anchor's block number, if the client left one.
pub unconstrained fn load_validity_anchor(token: AztecAddress) -> Option<u32> {
    capsules::load(token, VALIDITY_ANCHOR_CAPSULE, AztecAddress::zero())
}

/// `emit_validity`'s body, for `token`: publishes the payload in capsule `VALIDITY_PAYLOAD_CAPSULE` as
/// `validityLogsV1`, once its anchor is proved a block of this transaction's own chain. A screened S1's transaction
/// expires `SPEND_WINDOW` after that anchor's time, the latest a later spend of its outputs accepts it as landed
/// (`validityExpiredV1`); the label check bounds it only by the transaction's own anchor.
pub(crate) fn publish_validity(context: &mut PrivateContext, token: AztecAddress) {
    // Safety: data availability only. Readers check what is published as an S1 on its own (its signature over the
    // body, its signer's registration, its lists against this transaction), so another payload passes only as an
    // S1 those checks accept. Its anchor, and a screened S1's window, are also bound here, below.
    let loaded = unsafe { load_validity_payload(token) };
    assert(loaded.is_some(), "no validity payload");
    let payload = loaded.unwrap();
    assert(payload.len() != 0, "empty validity payload");
    // Safety: a hint. The header is proved at that number, and its hash must be the payload's anchor.
    let anchor = unsafe { load_validity_anchor(token) };
    assert(anchor.is_some(), "no validity anchor");
    let anchor_header = context.get_block_header_at(anchor.unwrap());
    assert(
        anchor_header.hash() == payload.get(VALIDITY_ANCHOR_INDEX),
        "S1 anchor not in this transaction's archive",
    );
    if payload.get(VALIDITY_KIND_INDEX) == VALIDITY_KIND_SCREENED {
        context.set_expiration_timestamp(anchor_header.timestamp() + SPEND_WINDOW);
    }
    let mut header = BoundedVec::new();
    header.extend_from_array(validity_header(payload));
    context.emit_private_log_unsafe(VALIDITY_DA_TAG_V1, header);
    let count = validity_chunk_count(payload);
    for c in 0..MAX_VALIDITY_CHUNKS {
        if c < count {
            context.emit_private_log_unsafe(VALIDITY_DA_TAG_V1, validity_chunk(payload, c));
        }
    }
}
