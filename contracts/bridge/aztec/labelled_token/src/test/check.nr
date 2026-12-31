// The token's wiring of `check_label`, driven through `transfer_private`; the library's own cases
// are the registry crate's.
use crate::test::{
    paths::{
        BIRTH_PATHS, BIRTH_ROOT, DEEP_LABELS, DEEP_PATHS, DEEP_ROOT, POOL_LABELS, POOL_PATHS, POOL_ROOT,
        SOLO_LABELS, SOLO_PATHS, SOLO_ROOT,
    },
    utils::{deploy_registry, L, mint, post, post_kept, post_now, setup, setup_with_registry, t0, transfer},
};
use asp_registry::{AspRootRegistry, label_check::LabelPath};
use aztec::protocol::address::AztecAddress;
use pp_hash::{hash_1, hash_2, MAX_DEPTH};

#[test]
unconstrained fn check_accepts_depths_1_and_19_and_promoted_leaf() {
    let s = setup();
    let cases = [
        (SOLO_ROOT, SOLO_LABELS[0], SOLO_PATHS[0]),
        (DEEP_ROOT, DEEP_LABELS[0], DEEP_PATHS[0]),
        (POOL_ROOT, POOL_LABELS[4], POOL_PATHS[4]),
    ];
    let now = t0(s);
    for i in 0..cases.len() {
        let (root, label, path) = cases[i];
        mint(s, s.user, 10, label);
        let at = now + 10 * (i as u64);
        post(s, at, 1 + (i as u64), root, BIRTH_ROOT);
        s.env.mine_block_at(at + 1);
        transfer(s, s.user, s.admin, 10, label, path);
    }
}

// The check runs before any note is selected: a holder of no notes is refused by the check, not by its balance.
#[test(should_fail_with = "NotMember")]
unconstrained fn check_failure_before_note_selection() {
    let s = setup();
    post_now(s, SOLO_ROOT, BIRTH_ROOT);
    transfer(s, s.user, s.admin, 20, L, POOL_PATHS[0]);
}

#[test(should_fail_with = "NotMember")]
unconstrained fn check_failure_wrong_sibling() {
    let s = setup();
    mint(s, s.user, 50, L);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    let mut path = POOL_PATHS[0];
    path.siblings[0] += 1;
    transfer(s, s.user, s.admin, 20, L, path);
}

#[test(should_fail_with = "NotMember")]
unconstrained fn check_failure_other_label_path() {
    let s = setup();
    mint(s, s.user, 50, L);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    transfer(s, s.user, s.admin, 20, L, POOL_PATHS[1]);
}

#[test(should_fail_with = "IndexOutOfRange")]
unconstrained fn check_failure_index_bit_above_depth() {
    let s = setup();
    mint(s, s.user, 50, L);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    let path = POOL_PATHS[0];
    transfer(s, s.user, s.admin, 20, L, LabelPath { index: path.index | 16, depth: path.depth, siblings: path.siblings });
}

#[test(should_fail_with = "DepthOutOfRange")]
unconstrained fn check_failure_depth_above_19() {
    let s = setup();
    mint(s, s.user, 50, L);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    let path = POOL_PATHS[0];
    transfer(s, s.user, s.admin, 20, L, LabelPath { index: path.index, depth: 20, siblings: path.siblings });
}

#[test(should_fail_with = "root unset")]
unconstrained fn check_failure_empty_registry() {
    let s = setup();
    mint(s, s.user, 50, L);
    transfer(s, s.user, s.admin, 20, L, POOL_PATHS[0]);
}

#[test(should_fail_with = "registry unset")]
unconstrained fn check_failure_unset_registry_address() {
    let s = setup_with_registry(AztecAddress::zero());
    mint(s, s.user, 50, L);
    transfer(s, s.user, s.admin, 20, L, POOL_PATHS[0]);
}

// The registry comes from the token's config, so a second registry that admits L admits nothing here.
#[test(should_fail_with = "NotMember")]
unconstrained fn check_failure_label_only_in_other_registry() {
    let mut s = setup();
    let other = deploy_registry(&mut s.env, s.admin, s.poster);
    mint(s, s.user, 50, L);
    let now = t0(s);
    s.env.set_next_block_timestamp(now);
    s.env.call_public(s.poster, AspRootRegistry::at(other).post_root(1, POOL_ROOT, BIRTH_ROOT, 101, now, 1, 1, 0));
    post(s, now + 1, 1, SOLO_ROOT, BIRTH_ROOT);
    s.env.mine_block_at(now + 2);
    transfer(s, s.user, s.admin, 20, L, POOL_PATHS[0]);
}

// No record ages out: a spend anchored ten years after the post still proves.
#[test]
unconstrained fn check_accepts_any_age() {
    let s = setup();
    mint(s, s.user, 50, L);
    let now = t0(s);
    post(s, now, 1, POOL_ROOT, BIRTH_ROOT);
    s.env.mine_block_at(now + 10 * 365 * 86_400);
    transfer(s, s.user, s.admin, 20, L, POOL_PATHS[0]);
}

// A post that keeps the prior leaves a path to it valid: a spend built before the post still proves.
#[test]
unconstrained fn check_accepts_path_to_kept_prior() {
    let s = setup();
    mint(s, s.user, 50, L);
    let now = t0(s);
    post(s, now, 1, POOL_ROOT, BIRTH_ROOT);
    post_kept(s, now + 1, 2, POOL_ROOT, BIRTH_ROOT + 1, hash_2([POOL_ROOT, BIRTH_ROOT]));
    s.env.mine_block_at(now + 2);
    transfer(s, s.user, s.admin, 20, L, POOL_PATHS[0]);
}

// A post that retires the prior, as one that drops a label does, leaves no path to it.
#[test(should_fail_with = "NotMember")]
unconstrained fn check_failure_path_to_retired_prior() {
    let s = setup();
    mint(s, s.user, 50, L);
    let now = t0(s);
    post(s, now, 1, POOL_ROOT, BIRTH_ROOT);
    post(s, now + 1, 2, POOL_ROOT, BIRTH_ROOT + 1);
    s.env.mine_block_at(now + 2);
    transfer(s, s.user, s.admin, 20, L, POOL_PATHS[0]);
}

// `L` sits in both subtrees, as a pool label the bot has also listed as a birth does; one root admits
// either path, so the notes need not say which subtree they came from.
#[test]
unconstrained fn check_accepts_label_in_either_subtree() {
    let s = setup();
    mint(s, s.user, 50, L);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    transfer(s, s.user, s.admin, 20, L, POOL_PATHS[0]);
    transfer(s, s.user, s.admin, 20, L, BIRTH_PATHS[1]);
}

/// `L` as a one-label birth list's root: a depth-1 path on the birth side, with the pool root as its sibling.
fn birth_solo() -> (Field, LabelPath) {
    let mut siblings = [0; MAX_DEPTH];
    siblings[0] = POOL_ROOT;
    (hash_1([L]), LabelPath { index: 1, depth: 1, siblings })
}

// The same depth-1 birth-side path passes once `L` is the birth list, and an empty list's zero root never admits it.
#[test]
unconstrained fn check_accepts_one_label_birth_list() {
    let s = setup();
    mint(s, s.user, 50, L);
    let (root, path) = birth_solo();
    post_now(s, POOL_ROOT, root);
    transfer(s, s.user, s.admin, 20, L, path);
}

#[test(should_fail_with = "NotMember")]
unconstrained fn check_failure_empty_birth_list() {
    let s = setup();
    mint(s, s.user, 50, L);
    post_now(s, POOL_ROOT, 0);
    transfer(s, s.user, s.admin, 20, L, birth_solo().1);
}
