//! An S1 as a reader without recovery takes it: the payload decoded as `@pp/bridge-spec`'s `decodeValidityPayloadV1`,
//! its logs reassembled as `decodeValidityLogsV1`, `validityDigestV1`, the canonical signature checked under the key
//! the S1 publishes as `s1Signer` checks it, and the key's registration leaf as `registerSignerLeaf`. Each refuses by
//! returning `false` or `none`, never by failing, so one hostile transaction cannot stop a reader that loops over many;
//! only a read of the reader's own chain that does not hold fails, and no transaction can make one.

use crate::validity_da::{
    MAX_VALIDITY_CHUNKS, MAX_VALIDITY_PAYLOAD, VALIDITY_ANCHOR_INDEX, VALIDITY_FIELDS_PER_LOG, VALIDITY_HEADER_LEN,
    VALIDITY_KIND_INDEX, VALIDITY_KIND_SCREENED, VALIDITY_V1, validity_payload_hash,
};
use aztec::hash::{compute_l1_to_l2_message_hash, compute_secret_hash};
use aztec::protocol::{
    abis::private_log::PrivateLog,
    address::{AztecAddress, EthAddress},
    blob_data::TxEffect,
    constants::{L1_TO_L2_MSG_TREE_HEIGHT, MAX_L2_TO_L1_MSGS_PER_TX, MAX_NOTE_HASHES_PER_TX, MAX_NULLIFIERS_PER_TX},
    hash::{compute_note_hash_nonce, compute_unique_note_hash, sha256_to_field},
    merkle_tree::root::root_from_sibling_path,
    traits::{Deserialize, Serialize},
};

/// The payload's fixed fields, before its three length-prefixed lists.
pub global VALIDITY_FIXED_LEN: u32 = 14;

/// The kind words `VALIDITY_KINDS` names after screened (`VALIDITY_KIND_SCREENED`): ragequit, then claims.
global KIND_CLAIMS: Field = 3;

/// The secp256k1 group order `n`, and `n / 2` rounded down, as 128-bit halves.
global N_HI: u128 = 0xfffffffffffffffffffffffffffffffe;
global N_LO: u128 = 0xbaaedce6af48a03bbfd25e8cd0364141;
global HALF_N_HI: u128 = 0x7fffffffffffffffffffffffffffffff;
global HALF_N_LO: u128 = 0x5d576e7357a4501ddfe92f46681b20a0;

/// The first 4 bytes of `keccak256("register_signer(bytes32,bytes32)")`, the registry's L1→L2 message selector.
global REGISTER_SIGNER_SELECTOR: [u8; 4] = [0x95, 0x8a, 0x76, 0x81];

/// A published S1 (`ValidityV1`), every 256-bit value as its high and low 128 bits.
pub struct ValidityRecord {
    pub link_hash: [Field; 2],
    pub anchor_block_hash: Field,
    pub kind: Field,
    /// `x` high, `x` low, `y` high, `y` low.
    pub key: [Field; 4],
    pub registration_leaf_index: Field,
    pub r: [Field; 2],
    pub s: [Field; 2],
    pub v: Field,
    pub required_nullifiers: BoundedVec<Field, MAX_NULLIFIERS_PER_TX>,
    pub siloed_note_hashes: BoundedVec<Field, MAX_NOTE_HASHES_PER_TX>,
    pub exit_message_hashes: BoundedVec<Field, MAX_L2_TO_L1_MSGS_PER_TX>,
}

unconstrained fn fits_u128(x: Field) -> bool {
    (x as u128) as Field == x
}

unconstrained fn fits_u64(x: Field) -> bool {
    (x as u64) as Field == x
}

unconstrained fn fits_u32(x: Field) -> bool {
    (x as u32) as Field == x
}

/// The list of at most `M` items, at least `min`, whose length field is `p[at]`; whether it reads, and where the next
/// list starts. Each bound is checked before the next uses the length: u32 arithmetic on an unchecked one overflows.
unconstrained fn read_list<let M: u32>(
    p: BoundedVec<Field, MAX_VALIDITY_PAYLOAD>,
    at: u32,
    min: u32,
) -> (bool, BoundedVec<Field, M>, u32) {
    let mut items = BoundedVec::new();
    let mut ok = at < p.len();
    let mut next = at;
    if ok {
        let n = p.get_unchecked(at);
        ok = fits_u32(n);
        if ok {
            let n = n as u32;
            ok = (n >= min) & (n <= M);
            if ok {
                ok = at + 1 + n <= p.len();
            }
            if ok {
                for j in 0..M {
                    if j < n {
                        items.push(p.get_unchecked(at + 1 + j));
                    }
                }
                next = at + 1 + n;
            }
        }
    }
    (ok, items, next)
}

/// The record `payload` encodes, or none for any payload `encodeValidityPayloadV1` would not produce: a short payload,
/// a 128-bit half that does not fit, an unknown kind, the zero key, an index past 64 bits, `v` past a byte, a list
/// outside its bounds, or fields after the last list.
pub unconstrained fn decode_validity_payload(p: BoundedVec<Field, MAX_VALIDITY_PAYLOAD>) -> Option<ValidityRecord> {
    let at = |i: u32| p.get_unchecked(i);
    let mut ok = p.len() >= VALIDITY_FIXED_LEN + 3;
    for i in [0, 1, 4, 5, 6, 7, 9, 10, 11, 12] {
        ok &= fits_u128(at(i));
    }
    let kind = at(VALIDITY_KIND_INDEX);
    ok &= (kind == VALIDITY_KIND_SCREENED) | (kind == VALIDITY_KIND_SCREENED + 1) | (kind == KIND_CLAIMS);
    ok &= (at(4) != 0) | (at(5) != 0) | (at(6) != 0) | (at(7) != 0);
    ok &= fits_u64(at(8));
    ok &= (at(13) as u8) as Field == at(13);
    let (n_ok, required_nullifiers, next) = read_list(p, VALIDITY_FIXED_LEN, 1);
    let (h_ok, siloed_note_hashes, next) = read_list(p, next, 0);
    let (e_ok, exit_message_hashes, end) = read_list(p, next, 0);
    ok &= n_ok & h_ok & e_ok & (end == p.len());
    if ok {
        Option::some(
            ValidityRecord {
                link_hash: [at(0), at(1)],
                anchor_block_hash: at(VALIDITY_ANCHOR_INDEX),
                kind,
                key: [at(4), at(5), at(6), at(7)],
                registration_leaf_index: at(8),
                r: [at(9), at(10)],
                s: [at(11), at(12)],
                v: at(13),
                required_nullifiers,
                siloed_note_hashes,
                exit_message_hashes,
            },
        )
    } else {
        Option::none()
    }
}

/// The payload one transaction's private logs publish under `siloed_tag`, as `decodeValidityLogsV1` reads them: every
/// log under the tag must be the one header or one of its chunks, in order, each of its exact length, and the payload
/// must hash to the header's hash. None otherwise, a missing header included. The header's count and length are
/// checked one bound at a time before any arithmetic uses them, since u32 arithmetic on unchecked values overflows.
pub unconstrained fn validity_payload_from_logs<let L: u32>(
    logs: [PrivateLog; L],
    siloed_tag: Field,
) -> Option<BoundedVec<Field, MAX_VALIDITY_PAYLOAD>> {
    let mut payload: BoundedVec<Field, MAX_VALIDITY_PAYLOAD> = BoundedVec::new();
    // Logs under the tag seen so far; the first is the header.
    let mut seen: u32 = 0;
    let mut ok = true;
    let mut count: u32 = 0;
    let mut length: u32 = 0;
    let mut hash: Field = 0;
    for log in logs {
        if (log.length > 0) & (log.fields[0] == siloed_tag) {
            if seen == 0 {
                let h = log.fields;
                ok &= (log.length == 1 + VALIDITY_HEADER_LEN) & (h[1] == VALIDITY_V1) & fits_u32(h[2]) & fits_u32(h[3]);
                if ok {
                    count = h[2] as u32;
                    length = h[3] as u32;
                    hash = h[4];
                    ok = (count >= 1) & (count <= MAX_VALIDITY_CHUNKS);
                    if ok {
                        ok = length <= count * VALIDITY_FIELDS_PER_LOG;
                    }
                    if ok {
                        ok = (length + VALIDITY_FIELDS_PER_LOG - 1) / VALIDITY_FIELDS_PER_LOG == count;
                    }
                }
            } else if ok & (seen <= count) {
                let left = length - payload.len();
                let want = if left < VALIDITY_FIELDS_PER_LOG { left } else { VALIDITY_FIELDS_PER_LOG };
                ok &= log.length == 1 + want;
                if ok {
                    for j in 0..VALIDITY_FIELDS_PER_LOG {
                        if j < want {
                            payload.push(log.fields[1 + j]);
                        }
                    }
                }
            } else {
                ok = false;
            }
            seen += 1;
        }
    }
    if ok {
        ok = (seen == 1 + count) & (count != 0);
    }
    if ok {
        ok = validity_payload_hash(payload) == hash;
    }
    if ok {
        Option::some(payload)
    } else {
        Option::none()
    }
}

unconstrained fn halves_bytes(hi: Field, lo: Field) -> [u8; 32] {
    let h: [u8; 16] = hi.to_be_bytes();
    let l: [u8; 16] = lo.to_be_bytes();
    let mut out = [0; 32];
    for i in 0..16 {
        out[i] = h[i];
        out[16 + i] = l[i];
    }
    out
}

/// `sha256` of a list's items, each as 32 big-endian bytes, as `validityPreimageV1` hashes each list.
unconstrained fn list_hash<let M: u32>(items: BoundedVec<Field, M>) -> [u8; 32] {
    let mut bytes = [0; M * 32];
    for i in 0..M {
        if i < items.len() {
            let word: [u8; 32] = items.get_unchecked(i).to_be_bytes();
            for j in 0..32 {
                bytes[i * 32 + j] = word[j];
            }
        }
    }
    sha256::sha256_var(bytes, items.len() * 32)
}

/// `validityDigestV1`: `sha256` of the 224-byte preimage
/// `abi.encode(VALIDITY_V1, kind, linkHash, anchorBlockHash, H(requiredNullifiers), H(siloedNoteHashes), H(exitMessageHashes))`.
pub unconstrained fn validity_digest_v1(record: ValidityRecord) -> [u8; 32] {
    let words: [[u8; 32]; 7] = [
        VALIDITY_V1.to_be_bytes(),
        record.kind.to_be_bytes(),
        halves_bytes(record.link_hash[0], record.link_hash[1]),
        record.anchor_block_hash.to_be_bytes(),
        list_hash(record.required_nullifiers),
        list_hash(record.siloed_note_hashes),
        list_hash(record.exit_message_hashes),
    ];
    let mut preimage = [0; 224];
    for w in 0..7 {
        for j in 0..32 {
            preimage[w * 32 + j] = words[w][j];
        }
    }
    sha256::digest(preimage)
}

/// `(hi, lo)` as a 256-bit number below `(lim_hi, lim_lo)`, or at most it when `inclusive`.
unconstrained fn below(hi: u128, lo: u128, lim_hi: u128, lim_lo: u128, inclusive: bool) -> bool {
    (hi < lim_hi) | ((hi == lim_hi) & ((lo < lim_lo) | (inclusive & (lo == lim_lo))))
}

/// Whether `r ‖ s` over `digest` verifies under `key` in the canonical form `canonicalSignatureV1` takes: `r` and `s`
/// in [1, n), `s ≤ n/2`, `v` 27 or 28. `v` is read for range only: nothing is recovered. The key is assumed on the
/// curve, which a reader establishes first through its registration.
pub unconstrained fn signature_verifies(key: [Field; 4], r: [Field; 2], s: [Field; 2], v: Field, digest: [u8; 32]) -> bool {
    let mut ok = (v == 27) | (v == 28);
    for x in [key[0], key[1], key[2], key[3], r[0], r[1], s[0], s[1]] {
        ok &= fits_u128(x);
    }
    if ok {
        let (r_hi, r_lo, s_hi, s_lo) = (r[0] as u128, r[1] as u128, s[0] as u128, s[1] as u128);
        ok = ((r_hi != 0) | (r_lo != 0)) & below(r_hi, r_lo, N_HI, N_LO, false);
        ok &= ((s_hi != 0) | (s_lo != 0)) & below(s_hi, s_lo, HALF_N_HI, HALF_N_LO, true);
    }
    if ok {
        let x = halves_bytes(key[0], key[1]);
        let y = halves_bytes(key[2], key[3]);
        let r = halves_bytes(r[0], r[1]);
        let s = halves_bytes(s[0], s[1]);
        let mut signature = [0; 64];
        for i in 0..32 {
            signature[i] = r[i];
            signature[32 + i] = s[i];
        }
        std::ecdsa_secp256k1::verify_signature(x, y, signature, digest)
    } else {
        false
    }
}

/// `registerSignerContent`: `sha256ToField(selector ‖ x ‖ y)`. `key`'s halves must each fit 128 bits.
pub unconstrained fn register_signer_content(key: [Field; 4]) -> Field {
    let x = halves_bytes(key[0], key[1]);
    let y = halves_bytes(key[2], key[3]);
    let mut bytes = [0; 68];
    for i in 0..4 {
        bytes[i] = REGISTER_SIGNER_SELECTOR[i];
    }
    for i in 0..32 {
        bytes[4 + i] = x[i];
        bytes[36 + i] = y[i];
    }
    sha256_to_field(bytes)
}

/// `registerSignerLeaf`: the L1→L2 message `tee_registry` sends on `chain_id` registering `key`, to `tee_l2_recipient`
/// at rollup `version`, under the registry's constant secret, at tree index `index`.
pub unconstrained fn register_signer_leaf(
    tee_registry: EthAddress,
    chain_id: Field,
    tee_l2_recipient: AztecAddress,
    version: Field,
    key: [Field; 4],
    index: Field,
) -> Field {
    compute_l1_to_l2_message_hash(
        tee_registry,
        chain_id,
        tee_l2_recipient,
        version,
        register_signer_content(key),
        compute_secret_hash([0]),
        index,
    )
}

/// What a PXE takes a token's protected outputs under: S1s of one link, signed by a key that link's TEE registry
/// registered with its L2 recipient.
#[derive(Deserialize, Eq, Serialize)]
pub struct DiscoveryPin {
    pub tee_registry: EthAddress,
    pub tee_l2_recipient: AztecAddress,
    /// `linkHashV1`'s high and low 128 bits.
    pub link_hash: [Field; 2],
}

/// `output_refusal`'s verdicts: taken, or the first check refused.
pub global OUTPUT_TAKEN: u8 = 0;
pub global REFUSED_DA: u8 = 1;
pub global REFUSED_LINK: u8 = 2;
pub global REFUSED_LISTING: u8 = 3;
pub global REFUSED_NULLIFIERS: u8 = 4;
pub global REFUSED_REGISTRATION: u8 = 6;
pub global REFUSED_SIGNATURE: u8 = 7;
pub global REFUSED_HELD: u8 = 8;
pub global REFUSED_ANCHOR: u8 = 9;
pub global REFUSED_EXPIRED: u8 = 10;

/// Why a read fails when the reader's node returns a registration witness that does not hold.
pub global REGISTRATION_WITNESS_FAILS: str<81> = "pp discovery: a registration witness does not prove its leaf in the L1 to L2 tree";

/// A registration witness lookup: the leaf's index and sibling path in the L1→L2 tree, if it holds the leaf.
pub type RegistrationWitness = Option<(Field, [Field; L1_TO_L2_MSG_TREE_HEIGHT])>;

/// What a reader knows of its own chain, for an S1's anchor and the block that carries its transaction.
pub struct ChainView<EnvArchive, EnvTime> {
    /// The number of the block with this hash if the reader's archive holds it, none if it does not; it fails when
    /// it cannot tell, so a read that fails is retried, never taken for an absent block.
    pub archived: unconstrained fn[EnvArchive](Field) -> Option<u32>,
    /// The time of the block with this number and hash; it fails when the reader cannot read that block's header.
    pub time_of: unconstrained fn[EnvTime](u32, Field) -> u64,
    /// The number and hash of the block that carries the transaction.
    pub landed: (u32, Field),
    /// Seconds from a screened S1's anchor to the latest its transaction may land: `SPEND_WINDOW`.
    pub spend_window: u64,
}

/// Whether every item is nonzero and in `set`: a transaction effect pads its arrays with zeros, so a zero item would
/// match padding.
unconstrained fn all_within<let M: u32, let N: u32>(items: BoundedVec<Field, M>, set: [Field; N]) -> bool {
    let mut ok = true;
    for i in 0..M {
        if i < items.len() {
            let item = items.get_unchecked(i);
            let mut found = false;
            for j in 0..N {
                found |= set[j] == item;
            }
            ok &= (item != 0) & found;
        }
    }
    ok
}

unconstrained fn count_of<let M: u32>(items: BoundedVec<Field, M>, x: Field) -> u32 {
    let mut count = 0;
    for i in 0..M {
        if (i < items.len()) & (items.get_unchecked(i) == x) {
            count += 1;
        }
    }
    count
}

/// Whether exactly one of the effect's note hashes is the unique hash of `siloed_note_hash` at its own index, under
/// that index's nonce from the effect's first nullifier, as a later spend requires. A PXE stores one note per index that
/// matches, so a hash held twice would show twice the value of what can be spent.
unconstrained fn held_once(siloed_note_hash: Field, effect: TxEffect) -> bool {
    let first_nullifier = effect.nullifiers[0];
    let mut held = 0;
    for i in 0..MAX_NOTE_HASHES_PER_TX {
        let h = effect.note_hashes[i];
        if h != 0 {
            if compute_unique_note_hash(compute_note_hash_nonce(first_nullifier, i), siloed_note_hash) == h {
                held += 1;
            }
        }
    }
    (first_nullifier != 0) & (held == 1)
}

/// The first of the anchor's checks `s1` fails under `chain`, or `OUTPUT_TAKEN`: its anchor is a block of the
/// reader's archive, and a screened S1's transaction landed at most `spend_window` after that block's time. A
/// transaction's own expiry is the prover's word, so the time is read from the block that carries it.
unconstrained fn anchor_refusal<EnvArchive, EnvTime>(s1: ValidityRecord, chain: ChainView<EnvArchive, EnvTime>) -> u8 {
    let anchor = (chain.archived)(s1.anchor_block_hash);
    if anchor.is_none() {
        REFUSED_ANCHOR
    } else if s1.kind == VALIDITY_KIND_SCREENED {
        let anchored = (chain.time_of)(anchor.unwrap_unchecked(), s1.anchor_block_hash);
        let landed = (chain.time_of)(chain.landed.0, chain.landed.1);
        if landed > anchored + chain.spend_window {
            REFUSED_EXPIRED
        } else {
            OUTPUT_TAKEN
        }
    } else {
        OUTPUT_TAKEN
    }
}

/// Whether the L1→L2 tree with root `root` holds `pin`'s registration of `s1`'s key at `s1`'s index: the leaf is
/// rebuilt at that index and its witness folded from it, so the index the S1 names is checked, never trusted. The leaf
/// commits to its index, so a sender reaches only a leaf the tree does not hold, which has no witness; a witness that
/// names another index or does not fold to `root` is a read that failed, and fails.
unconstrained fn registered<Env>(
    pin: DiscoveryPin,
    s1: ValidityRecord,
    chain_id: Field,
    version: Field,
    root: Field,
    witness_of: unconstrained fn[Env](Field) -> RegistrationWitness,
) -> bool {
    let index = s1.registration_leaf_index;
    // Folding takes the index's low bits only, and fails on an index past the tree.
    if (index as u64) < (1 << L1_TO_L2_MSG_TREE_HEIGHT as u64) {
        let leaf = register_signer_leaf(pin.tee_registry, chain_id, pin.tee_l2_recipient, version, s1.key, index);
        let witness = witness_of(leaf);
        if witness.is_some() {
            let (at, path) = witness.unwrap_unchecked();
            assert((at == index) & (root_from_sibling_path(leaf, index, path) == root), REGISTRATION_WITNESS_FAILS);
        }
        witness.is_some()
    } else {
        false
    }
}

/// The first check a protected output with siloed note hash `siloed_note_hash` fails under the S1 its transaction
/// `effect` publishes under `siloed_tag`, or `OUTPUT_TAKEN`. In order: the S1 reads as `decodeValidityLogsV1` reads
/// it; its link hash is the pinned one; it lists the output exactly once, and the effect holds it exactly once; its
/// required nullifiers are all among the effect's; the pinned registry registered its key with the pinned recipient
/// at the index it names, by a witness from `witness_of` that folds to `l1_to_l2_root`; its signature verifies under
/// that key; its anchor is a block of the reader's archive; and a screened S1's transaction landed within
/// `SPEND_WINDOW` of that anchor's time. A later spend of the output is held to the same rules but proves the
/// registration with a witness of its own, whatever index the S1 names: an output whose S1 names another index stays
/// spendable, and a pinned PXE does not show it. The S1's exits are not checked: an exit the transaction lacks takes
/// nothing from the output, whose value conservation already set apart from it, and settling the exit needs its
/// message. `chain_id`, `version` and `l1_to_l2_root` come from the reader's synced header, and `chain` reads its
/// archive. The key is on the curve once registered, so the signature, whose verification assumes it, runs after the
/// registration; the anchor's checks read the chain, so they run last.
pub unconstrained fn output_refusal<Env, EnvArchive, EnvTime>(
    pin: DiscoveryPin,
    siloed_note_hash: Field,
    effect: TxEffect,
    siloed_tag: Field,
    chain_id: Field,
    version: Field,
    l1_to_l2_root: Field,
    witness_of: unconstrained fn[Env](Field) -> RegistrationWitness,
    chain: ChainView<EnvArchive, EnvTime>,
) -> u8 {
    let payload = validity_payload_from_logs(effect.private_logs, siloed_tag);
    let record = if payload.is_some() {
        decode_validity_payload(payload.unwrap_unchecked())
    } else {
        Option::none()
    };
    if record.is_none() {
        REFUSED_DA
    } else {
        let s1 = record.unwrap_unchecked();
        if s1.link_hash != pin.link_hash {
            REFUSED_LINK
        } else if count_of(s1.siloed_note_hashes, siloed_note_hash) != 1 {
            REFUSED_LISTING
        } else if !held_once(siloed_note_hash, effect) {
            REFUSED_HELD
        } else if !all_within(s1.required_nullifiers, effect.nullifiers) {
            REFUSED_NULLIFIERS
        } else if !registered(pin, s1, chain_id, version, l1_to_l2_root, witness_of) {
            REFUSED_REGISTRATION
        } else if !signature_verifies(s1.key, s1.r, s1.s, s1.v, validity_digest_v1(s1)) {
            REFUSED_SIGNATURE
        } else {
            anchor_refusal(s1, chain)
        }
    }
}
