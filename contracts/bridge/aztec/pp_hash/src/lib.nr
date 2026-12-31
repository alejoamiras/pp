//! The pool's circom Poseidon and LeanIMT membership, the birth hashes of Aztec-born labels, and the S1's DA layout.
//! Mirrored by `@pp/bridge-spec` (TS) and checked against its generated vectors in keystone.
//! Assert messages are the shared rejection names.

pub mod birth;
mod circom_poseidon;
pub mod link;
mod test;
pub mod validity;
pub mod validity_da;

use aztec::protocol::traits::{Deserialize, Serialize};
use poseidon::poseidon::bn254;

/// The deepest path inside one subtree, so each list holds at most `2^MAX_SUBTREE_DEPTH` leaves.
pub global MAX_SUBTREE_DEPTH: u32 = 18;
/// The deepest path: a subtree path plus the level that joins the pool and birth subtrees.
pub global MAX_DEPTH: u32 = MAX_SUBTREE_DEPTH + 1;

/// A path in `@zk-kit/lean-imt`'s proof format, ending at the registry's posted root. `depth` counts
/// siblings (a lone left child is promoted unhashed, so it is not the tree height); bit `i` of `index`
/// is 1 when the node is the right child at level `i`; siblings past `depth` are 0.
#[derive(Deserialize, Eq, Serialize)]
pub struct LabelPath {
    pub index: u32,
    pub depth: u8,
    pub siblings: [Field; MAX_DEPTH],
}

/// circom Poseidon over one input (the ASP leaf is `hash_1([label])`). In a circuit it takes the pinned
/// permutation, which costs half the library's gates; unconstrained and public code keep the library's.
pub fn hash_1(inputs: [Field; 1]) -> Field {
    if std::runtime::is_unconstrained() {
        bn254::hash_1(inputs)
    } else {
        circom_poseidon::permute(circom_poseidon::x5_2_config(), [0, inputs[0]])[0]
    }
}

/// circom Poseidon over two inputs (a pool commitment, a LeanIMT node), dispatched as `hash_1`.
pub fn hash_2(inputs: [Field; 2]) -> Field {
    if std::runtime::is_unconstrained() {
        bn254::hash_2(inputs)
    } else {
        circom_poseidon::permute(circom_poseidon::x5_3_config(), [0, inputs[0], inputs[1]])[0]
    }
}

/// The root `path` implies for `leaf`. Asserts `depth <= 19`, `index < 2^depth` and zero siblings past
/// `depth`, so the padding is canonical. Equal siblings leave that level's direction bit free: a path
/// proves membership, never a position.
pub fn lean_imt_root(leaf: Field, path: LabelPath) -> Field {
    let depth = path.depth as u32;
    assert(depth <= MAX_DEPTH, "DepthOutOfRange");
    // One decomposition gives every level's direction and the range check below.
    let bits: [bool; 32] = (path.index as Field).to_le_bits();
    // `active[i]` is `i < depth`, built from equalities, which cost less than comparisons.
    let mut active = [false; MAX_DEPTH];
    let mut on = depth != 0;
    for i in 0..MAX_DEPTH {
        active[i] = on;
        on = on & (depth != i + 1);
    }
    // `index < 2^depth`: no bit at or above `depth`.
    for i in 0..32 {
        let below = if i < MAX_DEPTH { active[i] } else { false };
        assert(below | !bits[i], "IndexOutOfRange");
    }
    let mut node = leaf;
    for i in 0..MAX_DEPTH {
        let sibling = path.siblings[i];
        assert(active[i] | (sibling == 0), "SiblingOutOfRange");
        // Order the pair, then hash once: a hash inside each branch of a runtime `if` costs both.
        let (l, r) = if bits[i] { (sibling, node) } else { (node, sibling) };
        let parent = hash_2([l, r]);
        node = if active[i] { parent } else { node };
    }
    node
}

/// `leaf` is in the tree with `root`. An empty tree's root (0) admits nothing.
pub fn assert_lean_imt_member(leaf: Field, path: LabelPath, root: Field) {
    let computed = lean_imt_root(leaf, path);
    assert(root != 0, "ZeroRoot");
    assert(computed == root, "NotMember");
}

/// `leaf` is in the tree with `root` or, when `prior` is not 0, the tree with `prior`; returns the one it
/// is in. The path's root is computed once, and the failure keeps `assert_lean_imt_member`'s assertion
/// text, which clients match on.
pub fn assert_lean_imt_member_of(leaf: Field, path: LabelPath, root: Field, prior: Field) -> Field {
    let computed = lean_imt_root(leaf, path);
    let root = if (prior != 0) & (computed == prior) { prior } else { root };
    assert(root != 0, "ZeroRoot");
    assert(computed == root, "NotMember");
    root
}
