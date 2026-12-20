//! The logs that publish an S1 for data availability, as `@pp/bridge-spec`'s `validityLogsV1`: a header
//! `[VALIDITY_V1, chunkCount, payloadLength, payloadHash]`, then the payload in chunks of
//! `VALIDITY_FIELDS_PER_LOG`, each under `VALIDITY_DA_TAG_V1`, which the protocol silos with the emitting contract.
//! Layout only: what the payload's fields mean is the spec's.

use aztec::protocol::{
    constants::{MAX_PRIVATE_LOGS_PER_CALL, PRIVATE_LOG_SIZE_IN_FIELDS},
    hash::poseidon2_hash_subarray_with_separator,
};

/// `pp.bridge.validity.da.v1`, big-endian.
pub global VALIDITY_DA_TAG_V1: Field = 0x70702e6272696467652e76616c69646974792e64612e7631;
/// `pp.bridge.validity.v1`, big-endian: the header's first field.
pub global VALIDITY_V1: Field = 0x70702e6272696467652e76616c69646974792e7631;
/// The ASCII word "pvp1".
pub global DOM_SEP__PP_VALIDITY_PAYLOAD: u32 = 0x70767031;
/// A log's first field is its tag.
pub global VALIDITY_FIELDS_PER_LOG: u32 = PRIVATE_LOG_SIZE_IN_FIELDS - 1;
/// With the header, every log one call may emit: an S1 is published from a single call.
pub global MAX_VALIDITY_CHUNKS: u32 = MAX_PRIVATE_LOGS_PER_CALL - 1;
pub global MAX_VALIDITY_PAYLOAD: u32 = MAX_VALIDITY_CHUNKS * VALIDITY_FIELDS_PER_LOG;
pub global VALIDITY_HEADER_LEN: u32 = 4;
/// Where `encodeValidityPayloadV1` puts the S1's `anchorBlockHash`.
pub global VALIDITY_ANCHOR_INDEX: u32 = 2;
/// Where `encodeValidityPayloadV1` puts the S1's kind word.
pub global VALIDITY_KIND_INDEX: u32 = 3;
/// `VALIDITY_KINDS`'s word for a screened S1, the one kind whose transaction must land within its window.
pub global VALIDITY_KIND_SCREENED: Field = 1;

pub fn validity_payload_hash(payload: BoundedVec<Field, MAX_VALIDITY_PAYLOAD>) -> Field {
    poseidon2_hash_subarray_with_separator(payload.storage(), payload.len(), DOM_SEP__PP_VALIDITY_PAYLOAD)
}

pub fn validity_chunk_count(payload: BoundedVec<Field, MAX_VALIDITY_PAYLOAD>) -> u32 {
    (payload.len() + VALIDITY_FIELDS_PER_LOG - 1) / VALIDITY_FIELDS_PER_LOG
}

/// The header's fields after the tag.
pub fn validity_header(payload: BoundedVec<Field, MAX_VALIDITY_PAYLOAD>) -> [Field; VALIDITY_HEADER_LEN] {
    [
        VALIDITY_V1,
        validity_chunk_count(payload) as Field,
        payload.len() as Field,
        validity_payload_hash(payload),
    ]
}

/// Chunk `i`'s fields after the tag: the payload's fields from `i * VALIDITY_FIELDS_PER_LOG`, the last chunk short.
/// Empty for `i` at or past the chunk count.
pub fn validity_chunk(
    payload: BoundedVec<Field, MAX_VALIDITY_PAYLOAD>,
    i: u32,
) -> BoundedVec<Field, VALIDITY_FIELDS_PER_LOG> {
    let mut chunk = BoundedVec::new();
    for j in 0..VALIDITY_FIELDS_PER_LOG {
        let at = i * VALIDITY_FIELDS_PER_LOG + j;
        if at < payload.len() {
            chunk.push(payload.get_unchecked(at));
        }
    }
    chunk
}
