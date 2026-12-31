//! `linkHashV1` of `@pp/bridge-spec`, for a reader whose chain id and rollup version are field elements, and where a
//! hub keeps the two link values a token's discovery reads from it.

use aztec::protocol::{address::{AztecAddress, EthAddress}, traits::ToField};

/// `pp.bridge.link.v1` read as a big-endian integer: `LINK_V1`.
pub global LINK_V1: Field = 0x70702e6272696467652e6c696e6b2e7631;

/// Storage slots of `TokenBridgeHub`, which the token's discovery reads without importing the hub: a test of the hub
/// pins each to its compiled layout, and the token's test minter writes at them. A `PublicImmutable` keeps its value at
/// its slot and the value's hash in the slot after.
pub global HUB_PORTAL_OF_SLOT: Field = 7;
pub global HUB_TEE_REGISTRY_SLOT: Field = 9;
pub global HUB_TEE_L2_RECIPIENT_SLOT: Field = 11;

/// `linkHashV1` as its high and low 128 bits: `sha256` of the 256-byte preimage
/// `abi.encode(LINK_V1, chain_id, version, tee_registry, tee_l2_recipient, hub, token, portal)`. It hashes its inputs
/// as given: `linkHashV1` refuses a zero chain id or address, which this does not, and the caller keeps each L1 address
/// within 160 bits, which a deserialized `EthAddress` need not be.
pub unconstrained fn link_hash_v1(
    chain_id: Field,
    version: Field,
    tee_registry: EthAddress,
    tee_l2_recipient: AztecAddress,
    hub: AztecAddress,
    token: AztecAddress,
    portal: EthAddress,
) -> [Field; 2] {
    let words = [
        LINK_V1,
        chain_id,
        version,
        tee_registry.to_field(),
        tee_l2_recipient.to_field(),
        hub.to_field(),
        token.to_field(),
        portal.to_field(),
    ];
    let mut preimage = [0; 256];
    for w in 0..8 {
        let word: [u8; 32] = words[w].to_be_bytes();
        for j in 0..32 {
            preimage[w * 32 + j] = word[j];
        }
    }
    let digest = sha256::digest(preimage);
    let mut hi = 0;
    let mut lo = 0;
    for i in 0..16 {
        hi = hi * 256 + digest[i] as Field;
        lo = lo * 256 + digest[16 + i] as Field;
    }
    [hi, lo]
}
