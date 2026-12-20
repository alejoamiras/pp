use aztec::{oracle::capsules, protocol::{address::AztecAddress, hash::sha256_to_field}};
use pp_hash::validity_da::MAX_VALIDITY_PAYLOAD;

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
