use crate::AspRegistryProbe;
use crate::test::{post, setup, Setup};
use asp_registry::label_check::{check_label, LabelPath};
use aztec::test::helpers::test_environment::PrivateContextOptions;
use pp_hash::{hash_1, hash_2, lean_imt_root, MAX_DEPTH};

global POOL_LABELS: [Field; 4] = [0x11, 0x12, 0x13, 0x14];
global OTHER_LABELS: [Field; 4] = [0x21, 0x22, 0x23, 0x24];

/// A four-leaf LeanIMT over `hash_1([label])`: its root and the path to leaf `i`.
fn tree4(labels: [Field; 4], i: u32) -> (Field, LabelPath) {
    let h = labels.map(|label| hash_1([label]));
    let pairs = [hash_2([h[0], h[1]]), hash_2([h[2], h[3]])];
    let mut siblings = [0; MAX_DEPTH];
    siblings[0] = h[i ^ 1];
    siblings[1] = pairs[(i >> 1) ^ 1];
    (hash_2(pairs), LabelPath { index: i, depth: 2, siblings })
}

/// `sub` extended by the top level: `other` is the sibling there, and `side` is 1 when `sub`'s root is the
/// right child. The registry root is `hash_2([pool_root, 0])`, so a pool label's path ends with side 0
/// and sibling 0.
fn joined(sub: LabelPath, side: u32, other: Field) -> LabelPath {
    let mut siblings = sub.siblings;
    siblings[sub.depth as u32] = other;
    LabelPath { index: sub.index + (side << sub.depth as u32), depth: sub.depth + 1, siblings }
}

fn pool_path(i: u32) -> LabelPath {
    joined(tree4(POOL_LABELS, i).1, 0, 0)
}

/// Posts the pool tree; returns the registry root over it.
unconstrained fn post_tree(s: Setup, now: u64, sequence: u64) -> Field {
    let pool_root = tree4(POOL_LABELS, 0).0;
    post(s, now, sequence, pool_root, 0);
    hash_2([pool_root, 0])
}

/// Posts another pool root after the tree, keeping its root as the prior or retiring it.
unconstrained fn post_other(s: Setup, now: u64, sequence: u64, keep_prior: Field) {
    post(s, now, sequence, 0xdead, keep_prior);
}

unconstrained fn check(s: Setup, label: Field, path: LabelPath) -> Field {
    s.env.call_private(s.admin, AspRegistryProbe::at(s.probe).check(label, path))
}

#[test]
unconstrained fn check_accepts_pool_side() {
    let s = setup();
    let root = post_tree(s, s.t0, 1);
    s.env.mine_block_at(s.t0 + 1);
    assert_eq(check(s, POOL_LABELS[2], pool_path(2)), root);
}

// A second tree of labels joined right of the pool root: the registry root's right child is 0, which no
// tree of labels builds to, so the path, sound up to its own top, proves under no record.
#[test(should_fail_with = "NotMember")]
unconstrained fn check_rejects_label_right_of_pool_root() {
    let s = setup();
    let _ = post_tree(s, s.t0, 1);
    s.env.mine_block_at(s.t0 + 1);
    let pool_root = tree4(POOL_LABELS, 0).0;
    let path = joined(tree4(OTHER_LABELS, 1).1, 1, pool_root);
    assert_eq(lean_imt_root(hash_1([OTHER_LABELS[1]]), path), hash_2([pool_root, tree4(OTHER_LABELS, 0).0]));
    let _ = check(s, OTHER_LABELS[1], path);
}

#[test]
unconstrained fn check_accepts_spec_vector_path() {
    // `spike_deep_first` in packages/bridge-spec/vectors/v1.json, generated with @zk-kit/lean-imt: the
    // deepest subtree path, so with the join the path takes every level.
    let label = 0x000000000000000000000000000000000000000027e41b3246bec9b16e398115;
    let pool_root = 0x2ad4f687b3ba533fc05c3d3722ce1db5592af0561d40ff24505d86dd3119ffdd;
    let siblings = [
        0x0904609b9f95cbe482038bed9c5d139ed2d1ad937bf015c4d4b129ca145929da,
        0x1c0594e6b9d5c137783d38516ba87ac596bfeeb05a0fb9326753aad1406e03ee,
        0x2092a3f868ff8f5dbbd76ec36d01cb90f83eee595cdede3b1e2abb74f75f5ff7,
        0x0b066886380695e4d3b055d26456d6cae1f88f0356d500aebef6c5b1318a0509,
        0x29cd782a2b848bfa1f68737df346fac9058a2c7a0089eabfb867200c34f3cc13,
        0x14b18ad1f90aa19ff95a76a1ea33f87755cbc4f869c96a6dcb7652c3707896d1,
        0x1dc2304a49d2a380e4cea388698839df58397a166864598f73411fe9e0a607d4,
        0x071ffe34bdfd496daf1e04f77e2d51d047d9e3f279267ffdaa02a3d831457a17,
        0x278d1a7d6bd3d6e5ca0a082f2ffabf9e77b5daf405d9ea8150ab286c569e9626,
        0x1183a69dd1f5ac068e301a96fb65a349bb1dc869d35cc32bc3bf17d1fe3ac0e3,
        0x174150060c7b85b7e62ba729f0ae38939128e3efa35e1a43310d316aaf12c679,
        0x05525fc42b746cc2a60ce825b823817076e23df1045e67283db77c1ad0fb89b1,
        0x2e0a0bf0e9b3f7a2467e06e2d03e00db38afe8da528aeca2f9d1e0e1fbee03f5,
        0x2bbbde17feffb0555ec1d21fe3b37cff69ff3c6e405ff2e6e419dadc2d988537,
        0x0b0f285aab66114d770d83048d35f24eead76ae42a083b954ff2ce517bfe2c36,
        0x02a2889bab5d1da2b593034cfecea6c5e081fe18f7df2832a61ca26e1d3ebbe9,
        0x23d2b8d2bee56df8cb52df746c56dcaba7f147d282e0690795256025c8b159b3,
        0x20dda15ebef32992b6d2c2c5ed26993bf2f5c7fb79d52919359629f2971b506a,
        0,
    ];
    let s = setup();
    post(s, s.t0, 1, pool_root, 0);
    s.env.mine_block_at(s.t0 + 1);
    let path = joined(LabelPath { index: 0, depth: 18, siblings }, 0, 0);
    assert_eq(path.depth as u32, MAX_DEPTH);
    assert_eq(check(s, label, path), hash_2([pool_root, 0]));
}

#[test]
unconstrained fn check_accepts_promoted_leaf() {
    // Three leaves: the third has no right sibling, so it rises unhashed and its subtree path has one level.
    let h = POOL_LABELS.map(|label| hash_1([label]));
    let left = hash_2([h[0], h[1]]);
    let mut siblings = [0; MAX_DEPTH];
    siblings[0] = left;
    let s = setup();
    post(s, s.t0, 1, hash_2([left, h[2]]), 0);
    s.env.mine_block_at(s.t0 + 1);
    let _ = check(s, POOL_LABELS[2], joined(LabelPath { index: 1, depth: 1, siblings }, 0, 0));
}

#[test(should_fail_with = "NotMember")]
unconstrained fn check_rejects_wrong_sibling() {
    let s = setup();
    let _ = post_tree(s, s.t0, 1);
    s.env.mine_block_at(s.t0 + 1);
    let mut path = pool_path(2);
    path.siblings[1] += 1;
    let _ = check(s, POOL_LABELS[2], path);
}

#[test(should_fail_with = "NotMember")]
unconstrained fn check_rejects_wrong_label() {
    let s = setup();
    let _ = post_tree(s, s.t0, 1);
    s.env.mine_block_at(s.t0 + 1);
    let _ = check(s, POOL_LABELS[3], pool_path(2));
}

// The top direction bit is part of the path: the pool root claimed as the right child hashes the join
// in the wrong order.
#[test(should_fail_with = "NotMember")]
unconstrained fn check_rejects_wrong_side() {
    let s = setup();
    let _ = post_tree(s, s.t0, 1);
    s.env.mine_block_at(s.t0 + 1);
    let mut path = pool_path(2);
    path.index += 1 << 2;
    let _ = check(s, POOL_LABELS[2], path);
}

// A path that stops at the pool root proves the pool root, which the registry never serves on its own.
#[test(should_fail_with = "NotMember")]
unconstrained fn check_rejects_subtree_only_path() {
    let s = setup();
    let _ = post_tree(s, s.t0, 1);
    s.env.mine_block_at(s.t0 + 1);
    let _ = check(s, POOL_LABELS[2], tree4(POOL_LABELS, 2).1);
}

#[test(should_fail_with = "path depth zero")]
unconstrained fn check_rejects_depth_zero() {
    let s = setup();
    let _ = post_tree(s, s.t0, 1);
    s.env.mine_block_at(s.t0 + 1);
    let _ = check(s, POOL_LABELS[2], LabelPath { index: 0, depth: 0, siblings: [0; MAX_DEPTH] });
}

#[test(should_fail_with = "SiblingOutOfRange")]
unconstrained fn check_rejects_nonzero_padding() {
    let s = setup();
    let _ = post_tree(s, s.t0, 1);
    s.env.mine_block_at(s.t0 + 1);
    let mut path = pool_path(2);
    path.siblings[path.depth as u32] = 1;
    let _ = check(s, POOL_LABELS[2], path);
}

#[test]
unconstrained fn check_accepts_prior_root() {
    let s = setup();
    let root = post_tree(s, s.t0, 1);
    post_other(s, s.t0 + 1, 2, root);
    s.env.mine_block_at(s.t0 + 2);
    assert_eq(check(s, POOL_LABELS[2], pool_path(2)), root);
}

#[test(should_fail_with = "NotMember")]
unconstrained fn check_rejects_retired_prior() {
    let s = setup();
    let _ = post_tree(s, s.t0, 1);
    post_other(s, s.t0 + 1, 2, 0);
    s.env.mine_block_at(s.t0 + 2);
    let _ = check(s, POOL_LABELS[2], pool_path(2));
}

#[test(should_fail_with = "NotMember")]
unconstrained fn check_rejects_root_two_posts_back() {
    let s = setup();
    let root = post_tree(s, s.t0, 1);
    post_other(s, s.t0 + 1, 2, root);
    post(s, s.t0 + 2, 3, 0xbeef, hash_2([0xdead, 0]));
    s.env.mine_block_at(s.t0 + 3);
    let _ = check(s, POOL_LABELS[2], pool_path(2));
}

// No record ages out: a check anchored ten years after the post passes.
#[test]
unconstrained fn check_accepts_any_age() {
    let s = setup();
    let root = post_tree(s, s.t0, 1);
    s.env.mine_block_at(s.t0 + 10 * 365 * 86_400);
    assert_eq(check(s, POOL_LABELS[2], pool_path(2)), root);
}

#[test]
unconstrained fn check_uses_anchor_record_not_current() {
    let s = setup();
    let root = post_tree(s, s.t0, 1);
    let anchor = s.env.last_block_number();
    post(s, s.t0 + 1, 2, 0xdead, 0);
    s.env.mine_block_at(s.t0 + 2);
    let anchored = s.env.private_context_opts(
        PrivateContextOptions::new().at_anchor_block_number(anchor),
        |context| check_label(context, s.registry, POOL_LABELS[2], pool_path(2)),
    );
    assert_eq(anchored, root);
}

#[test]
unconstrained fn check_then_live_accepts_unchanged() {
    let s = setup();
    let _ = post_tree(s, s.t0, 1);
    s.env.mine_block_at(s.t0 + 1);
    s.env.call_private(s.admin, AspRegistryProbe::at(s.probe).check_then_live(POOL_LABELS[2], pool_path(2)));
}

// A TXE transaction anchors at the latest block, so it cannot meet a newer record in public: the private
// half runs alone, then the public half after the next post.
unconstrained fn checked_then_posted(s: Setup, keep: bool) -> Field {
    let root = post_tree(s, s.t0, 1);
    s.env.mine_block_at(s.t0 + 1);
    let anchored = s.env.private_context(|context| check_label(context, s.registry, POOL_LABELS[2], pool_path(2)));
    post_other(s, s.t0 + 2, 2, if keep { root } else { 0 });
    s.env.set_next_block_timestamp(s.t0 + 3);
    anchored
}

#[test]
unconstrained fn live_accepts_checked_root_after_kept_post() {
    let s = setup();
    let anchored = checked_then_posted(s, true);
    s.env.call_public(s.admin, AspRegistryProbe::at(s.probe).live(anchored));
}

#[test(should_fail_with = "root retired")]
unconstrained fn live_rejects_checked_root_after_retiring_post() {
    let s = setup();
    let anchored = checked_then_posted(s, false);
    s.env.call_public(s.admin, AspRegistryProbe::at(s.probe).live(anchored));
}
