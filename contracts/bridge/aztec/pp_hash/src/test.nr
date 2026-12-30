use crate::{assert_lean_imt_member, assert_lean_imt_member_of, hash_1, hash_2, lean_imt_root, LabelPath, MAX_DEPTH};
use crate::circom_poseidon::{permute, permute_with, x5_2_config, x5_3_config};
use poseidon::poseidon::bn254;
use crate::birth::{
    birth_id, birth_label, birth_nullifier, DOM_SEP__PP_BIRTH_ID, DOM_SEP__PP_BIRTH_LABEL,
    DOM_SEP__PP_BIRTH_NULLIFIER,
};
use crate::validity::validity_payload_from_logs;
use crate::validity_da::{
    DOM_SEP__PP_VALIDITY_PAYLOAD, MAX_VALIDITY_CHUNKS, MAX_VALIDITY_PAYLOAD, VALIDITY_FIELDS_PER_LOG, VALIDITY_HEADER_LEN,
    validity_chunk, validity_header,
};
use aztec::protocol::abis::private_log::PrivateLog;
use aztec::protocol::constants::{MAX_PRIVATE_LOGS_PER_TX, PRIVATE_LOG_CIPHERTEXT_LEN, PRIVATE_LOG_SIZE_IN_FIELDS};
use aztec::hash::compute_siloed_nullifier;
use aztec::protocol::address::AztecAddress;
use aztec::protocol::traits::{Empty, FromField};

fn siblings<let N: u32>(head: [Field; N]) -> [Field; MAX_DEPTH] {
    let mut out = [0; MAX_DEPTH];
    for i in 0..N {
        out[i] = head[i];
    }
    out
}

fn path<let N: u32>(index: u32, head: [Field; N]) -> LabelPath {
    LabelPath { index, depth: N as u8, siblings: siblings(head) }
}

#[test]
fn circom_poseidon_matches_circomlibjs() {
    assert(hash_1(witness([0])) == 0x2a09a9fd93c590c26b91effbb2499f07e8f7aa12e2b4940a3aed2411cb65e11c);
    assert(hash_2(witness([1, 2])) == 0x115cc0f5e7d690413df64c6b9662e9cf2a3617f2743245519e19607a4417189a);
}

// Leaves l0, l1, l2: root = H(H(l0, l1), l2), with l2 promoted past the first level.
#[test]
fn three_leaf_tree_by_hand() {
    let (l0, l1, l2) = witness((hash_1([1]), hash_1([2]), hash_1([3])));
    let n01 = hash_2([l0, l1]);
    let root = hash_2([n01, l2]);
    assert(lean_imt_root(l0, path(0, [l1, l2])) == root);
    assert(lean_imt_root(l1, path(1, [l0, l2])) == root);
    assert(lean_imt_root(l2, path(1, [n01])) == root);
    assert_lean_imt_member(l2, path(1, [n01]), root);
    // A one-leaf tree's root is the leaf.
    assert_lean_imt_member(l0, path(0, []), l0);
}

// The deepest path a combined root takes: an 18-level subtree path plus the top level.
#[test]
fn depth_19_is_accepted() {
    let siblings = [7; MAX_DEPTH];
    let mut node = hash_1([1]);
    for i in 0..MAX_DEPTH {
        node = hash_2([node, siblings[i]]);
    }
    assert(lean_imt_root(hash_1([1]), witness(LabelPath { index: 0, depth: 19, siblings })) == node);
}

#[test(should_fail_with = "DepthOutOfRange")]
fn depth_20_is_refused() {
    let _ = lean_imt_root(1, witness(LabelPath { index: 0, depth: 20, siblings: [0; MAX_DEPTH] }));
}

#[test(should_fail_with = "IndexOutOfRange")]
fn index_bit_at_depth_is_refused() {
    let _ = lean_imt_root(1, witness(path(4, [5, 6])));
}

#[test(should_fail_with = "SiblingOutOfRange")]
fn sibling_past_depth_is_refused() {
    let mut p = path(0, [5]);
    p.siblings[1] = 1;
    let _ = lean_imt_root(1, witness(p));
}

#[test(should_fail_with = "ZeroRoot")]
fn root_zero_admits_nothing() {
    assert_lean_imt_member(0, witness(path(0, [])), witness(0));
}

#[test(should_fail_with = "NotMember")]
fn wrong_root_is_refused() {
    assert_lean_imt_member(witness(1), witness(path(0, [])), 2);
}

// Either root admits a leaf of its own tree and names the one it matched; a zero prior admits nothing.
#[test]
fn either_root_admits_its_own_leaves() {
    let (l0, l1) = witness((hash_1([1]), hash_1([2])));
    let root = hash_2([l0, l1]);
    assert(assert_lean_imt_member_of(l0, path(0, [l1]), root, l1) == root);
    assert(assert_lean_imt_member_of(l1, path(0, []), root, l1) == l1);
    assert(assert_lean_imt_member_of(l1, path(1, [l0]), root, 0) == root);
}

#[test(should_fail_with = "NotMember")]
fn neither_root_is_refused() {
    assert_lean_imt_member_of(witness(1), witness(path(0, [])), 2, 3);
}

// A zero prior never matches a path whose root is 0; the current root of 0 is refused first.
#[test(should_fail_with = "ZeroRoot")]
fn zero_prior_admits_nothing() {
    assert_lean_imt_member_of(0, witness(path(0, [])), witness(0), witness(0));
}

// The S1 payload hash's separator is the ASCII word "pvp1"; the TS codec hashes under the same one, or keystone's
// `validity` vectors fail.
#[test]
fn validity_payload_separator_is_pvp1() {
    let mut word: u32 = 0;
    for b in "pvp1".as_bytes() {
        word = word * 256 + b as u32;
    }
    assert(DOM_SEP__PP_VALIDITY_PAYLOAD == word);
}

// The same inputs and outputs as birth.test.ts in @pp/bridge-spec.
#[test]
fn birth_hashes_match_ts() {
    assert(DOM_SEP__PP_BIRTH_LABEL == 0x70626c31);
    assert(DOM_SEP__PP_BIRTH_NULLIFIER == 0x70626e31);
    assert(DOM_SEP__PP_BIRTH_ID == 0x70626931);
    let token = AztecAddress::from_field(0x7001);
    let owner = AztecAddress::from_field(0x0e01);
    let label = birth_label(token, owner, 1_000_000, 0x5ec0);
    assert(label == 0x1dbf894b632234f02d6cd78fe19f8c444b803861174b337c408a4f7928831d18);
    let nullifier = birth_nullifier(owner, 0x5ec0);
    assert(nullifier == 0x074a84c1a9e6c8067e55ed0f2f9dae9add95e290f670240d3c1948a77097ae36);
    assert(
        compute_siloed_nullifier(token, nullifier)
            == 0x21cb9b4a4aa712a1146e4ae2fcee22c3a026478a38765180970396ab564bbbe9,
    );
    assert(birth_id(label, 0x5ec0) == 0x11bac41f6aee342ca7df5b45f6ee20ac2fca368a1c982b10d818ba4ab586726b);
}

unconstrained fn opaque<T>(x: T) -> T {
    x
}

/// `x` as a runtime witness, so the compiler cannot fold the constraints a test means to exercise.
fn witness<T>(x: T) -> T {
    // Safety: test input only; the test asserts on whatever value comes back.
    unsafe { opaque(x) }
}

// nargo runs a test without arguments as a circuit, where `hash_1` and `hash_2` take the pinned
// permutation: each must equal the library's, over edge values and a chain of pseudo-random ones.
#[test]
fn pinned_poseidon_matches_library_in_circuit() {
    assert(!std::runtime::is_unconstrained());
    let edges: [Field; 6] = witness([0, 1, 2, -1, -2, 0x100000000000000000000000000000000]);
    for i in 0..edges.len() {
        for j in 0..edges.len() {
            assert(hash_2([edges[i], edges[j]]) == bn254::hash_2([edges[i], edges[j]]));
        }
        assert(hash_1([edges[i]]) == bn254::hash_1([edges[i]]));
    }
    let mut a = witness(0x0a5b);
    let mut b = witness(0x1abe1);
    for _ in 0..32 {
        assert(hash_1([a]) == bn254::hash_1([a]));
        assert(hash_2([a, b]) == bn254::hash_2([a, b]));
        b = bn254::hash_2([b, a]);
        a = bn254::hash_1([b]);
    }
}

// The fuzzer's inputs, on the same permutation the circuit uses.
#[test]
fn pinned_poseidon_matches_library(a: Field, b: Field) {
    assert(permute(x5_2_config(), [0, a])[0] == bn254::hash_1([a]));
    assert(permute(x5_3_config(), [0, a, b])[0] == bn254::hash_2([a, b]));
}

unconstrained fn same(x: Field) -> Field {
    x
}

unconstrained fn off_by_one(x: Field) -> Field {
    x + 1
}

// A pin's witness is bound to its value: the honest hint proves, any other fails the circuit at the pin.
#[test]
fn honest_pin_hint_proves() {
    let (a, b) = witness((1, 2));
    assert(permute_with(x5_2_config(), [0, a], same)[0] == bn254::hash_1([a]));
    assert(permute_with(x5_3_config(), [0, a, b], same)[0] == bn254::hash_2([a, b]));
}

#[test(should_fail)]
fn wrong_pin_hint_fails_the_two_input_circuit() {
    let (a, b) = witness((1, 2));
    let _ = permute_with(x5_3_config(), [0, a, b], off_by_one);
}

#[test(should_fail)]
fn wrong_pin_hint_fails_the_one_input_circuit() {
    let _ = permute_with(x5_2_config(), [0, witness(1)], off_by_one);
}

// The shift-per-level implementation `lean_imt_root` replaced, kept as the reference it must agree with.
fn reference_root(leaf: Field, path: LabelPath) -> Field {
    let depth = path.depth as u32;
    assert(depth <= MAX_DEPTH, "DepthOutOfRange");
    assert((path.index as u64) < (1 as u64 << depth as u64), "IndexOutOfRange");
    let mut node = leaf;
    for i in 0..MAX_DEPTH {
        let active = i < depth;
        let sibling = path.siblings[i];
        assert(active | (sibling == 0), "SiblingOutOfRange");
        let (l, r) = if ((path.index >> i) & 1) == 1 {
            (sibling, node)
        } else {
            (node, sibling)
        };
        let parent = hash_2([l, r]);
        node = if active { parent } else { node };
    }
    node
}

fn full_path(index: u32, depth: u32) -> LabelPath {
    let mut siblings = [0; MAX_DEPTH];
    for i in 0..MAX_DEPTH {
        if i < depth {
            siblings[i] = 0x51b + i as Field;
        }
    }
    LabelPath { index, depth: depth as u8, siblings }
}

// Every depth from 0 to 19, at index 0, at the largest index and at an alternating one, in a circuit.
#[test]
fn every_depth_and_its_extreme_indices_match_the_reference() {
    for d in 0..MAX_DEPTH + 1 {
        let largest = ((1 as u64 << d as u64) - 1) as u32;
        for index in [0, largest, largest & 0x55555] {
            let p = witness(full_path(index, d));
            assert(lean_imt_root(7, p) == reference_root(7, p));
        }
    }
}

#[test(should_fail_with = "IndexOutOfRange")]
fn index_at_depth_zero_is_refused() {
    let _ = lean_imt_root(1, witness(full_path(1, 0)));
}

#[test(should_fail_with = "IndexOutOfRange")]
fn index_two_to_the_19_is_refused() {
    let _ = lean_imt_root(1, witness(full_path(1 << 19, 19)));
}

#[test(should_fail_with = "IndexOutOfRange")]
fn top_index_bit_is_refused() {
    let _ = lean_imt_root(1, witness(full_path(1 << 31, 18)));
}

#[test(should_fail_with = "IndexOutOfRange")]
fn largest_u32_index_is_refused() {
    let _ = lean_imt_root(1, witness(full_path(4294967295, 19)));
}

// The checks keep their order: depth, then index, then siblings.
#[test(should_fail_with = "DepthOutOfRange")]
fn depth_is_checked_before_index() {
    let _ = lean_imt_root(1, witness(LabelPath { index: 4294967295, depth: 20, siblings: [1; MAX_DEPTH] }));
}

#[test(should_fail_with = "IndexOutOfRange")]
fn index_is_checked_before_siblings() {
    let mut p = full_path(8, 3);
    p.siblings[5] = 1;
    let _ = lean_imt_root(1, witness(p));
}

// Fuzzed valid paths: any depth, any index below 2^depth, any leaf.
#[test]
fn valid_paths_match_the_reference(leaf: Field, index: u32, depth: u8) {
    let d = (depth % 20) as u32;
    let p = full_path(((index as u64) & ((1 as u64 << d as u64) - 1)) as u32, d);
    assert(lean_imt_root(leaf, p) == reference_root(leaf, p));
}

/// `payload` as one S1 publishes it under `tag`: its header, then its chunks, from log `at` on. Returns the next free log.
unconstrained fn put_s1<let L: u32>(
    logs: &mut [PrivateLog; L],
    at: u32,
    tag: Field,
    payload: BoundedVec<Field, MAX_VALIDITY_PAYLOAD>,
) -> u32 {
    let header = validity_header(payload);
    let mut h = [0; PRIVATE_LOG_SIZE_IN_FIELDS];
    h[0] = tag;
    for k in 0..VALIDITY_HEADER_LEN {
        h[k + 1] = header[k];
    }
    logs[at] = PrivateLog::new(h, 1 + VALIDITY_HEADER_LEN);
    let mut next = at + 1;
    for c in 0..MAX_VALIDITY_CHUNKS {
        let chunk = validity_chunk(payload, c);
        if chunk.len() > 0 {
            let mut f = [0; PRIVATE_LOG_SIZE_IN_FIELDS];
            f[0] = tag;
            for k in 0..VALIDITY_FIELDS_PER_LOG {
                if k < chunk.len() {
                    f[k + 1] = chunk.get_unchecked(k);
                }
            }
            logs[next] = PrivateLog::new(f, 1 + chunk.len());
            next += 1;
        }
    }
    next
}

// One S1 per transaction and token: a second complete S1 under the same tag, a copy or another payload, voids the
// transaction's S1, as `decodeValidityLogsV1` reads it.
#[test]
unconstrained fn a_second_s1_under_the_tag_voids_the_first() {
    let tag = 0x5100;
    let first = BoundedVec::<Field, MAX_VALIDITY_PAYLOAD>::from_array([1, 2, 3]);
    let mut long = BoundedVec::<Field, MAX_VALIDITY_PAYLOAD>::new();
    for i in 0..VALIDITY_FIELDS_PER_LOG + 1 {
        long.push(0x7000 + i as Field);
    }
    for alone in [first, long] {
        let mut one = [PrivateLog::empty(); MAX_PRIVATE_LOGS_PER_TX];
        let _ = put_s1(&mut one, 0, tag, alone);
        assert(validity_payload_from_logs(one, tag).expect(f"one S1") == alone);
    }
    for second in [first, long] {
        let mut two = [PrivateLog::empty(); MAX_PRIVATE_LOGS_PER_TX];
        let next = put_s1(&mut two, 0, tag, first);
        let _ = put_s1(&mut two, next, tag, second);
        assert(validity_payload_from_logs(two, tag).is_none(), "a second S1 under the tag");
    }
}

// aztec-nr delivers every message as its tag and one ciphertext of PRIVATE_LOG_CIPHERTEXT_LEN fields. A full chunk has
// that length too, so only the header's length and the exact log count keep a message log out of an S1, as
// `decodeValidityLogsV1` reads it.
#[test]
unconstrained fn a_message_log_under_the_tag_at_a_length_no_header_has_voids_the_s1() {
    let tag = 0x5100;
    let message = 1 + PRIVATE_LOG_CIPHERTEXT_LEN;
    assert((1 + VALIDITY_HEADER_LEN != message) & (1 + VALIDITY_FIELDS_PER_LOG == message));
    let mut long = BoundedVec::<Field, MAX_VALIDITY_PAYLOAD>::new();
    for i in 0..VALIDITY_FIELDS_PER_LOG + 1 {
        long.push(0x7000 + i as Field);
    }
    let mut delivered = [0; PRIVATE_LOG_SIZE_IN_FIELDS];
    delivered[0] = tag;
    for k in 1..PRIVATE_LOG_SIZE_IN_FIELDS {
        delivered[k] = 0x6000 + k as Field;
    }
    // Before the header, then between the header and its chunks.
    for between in [false, true] {
        let mut logs = [PrivateLog::empty(); MAX_PRIVATE_LOGS_PER_TX];
        let _ = put_s1(&mut logs, 1, tag, long);
        if between {
            logs[0] = logs[1];
        }
        logs[if between { 1 } else { 0 }] = PrivateLog::new(delivered, message);
        assert(validity_payload_from_logs(logs, tag).is_none(), "a message log beside the S1");
    }
    // The header's own words, then the short last chunk's, at a message log's length: only that log's length check
    // refuses it.
    for last in [false, true] {
        let mut logs = [PrivateLog::empty(); MAX_PRIVATE_LOGS_PER_TX];
        let next = put_s1(&mut logs, 0, tag, long);
        assert(validity_payload_from_logs(logs, tag).is_some());
        let i = if last { next - 1 } else { 0 };
        logs[i] = PrivateLog::new(logs[i].fields, message);
        assert(validity_payload_from_logs(logs, tag).is_none(), "an S1 log at a message log's length");
    }
}
