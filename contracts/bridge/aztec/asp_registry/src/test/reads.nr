use crate::AspRootRegistry::{self, RECORD_FIELDS, RootRecord};
use crate::label_check::{live_roots, record_at_anchor, SPEND_WINDOW};
use crate::test::utils::{current, POOL_ROOT, post_at, post_kept_at, post_pool_at, Setup, setup};
use aztec::{
    protocol::address::AztecAddress,
    test::helpers::test_environment::PrivateContextOptions,
    utils::WithHash,
};
use pp_hash::hash_2;

unconstrained fn posted_then_anchor(s: Setup, root_time: u64, anchor: u64) {
    post_at(s, s.poster, s.t0, 1, 100, root_time);
    s.env.mine_block_at(anchor);
}

/// Overwrites the stored record (and its hash) directly, as no honest post could.
unconstrained fn forge(s: Setup, record: RootRecord) {
    let slot = AspRootRegistry::storage_layout().current.slot;
    s.env.public_context_at(s.registry, |context| context.storage_write(slot, WithHash::new(record)));
}

#[test]
unconstrained fn read_equals_get_current_at_anchor() {
    let s = setup();
    post_pool_at(s, s.poster, s.t0, 1, 0xa1, 0xc3, s.t0 - 4);
    s.env.mine_block_at(s.t0 + 1);
    let read = s.env.private_context(|context| record_at_anchor(context, s.registry));
    assert_eq(read, current(s));
    assert_eq(
        read,
        RootRecord {
            sequence: 1,
            pool_root: 0xa1,
            l1_block: 0xc3,
            root_time: s.t0 - 4,
            root: hash_2([0xa1, 0]),
            prior_root: 0,
        },
    );
}

#[test]
unconstrained fn read_returns_record_at_anchor_not_later() {
    let s = setup();
    post_pool_at(s, s.poster, s.t0, 1, 0xa1, 100, s.t0);
    let first = s.env.last_block_number();
    post_pool_at(s, s.poster, s.t0 + 1, 2, 0xa2, 101, s.t0 + 1);
    s.env.mine_block_at(s.t0 + 2);
    let old = s.env.private_context_opts(
        PrivateContextOptions::new().at_anchor_block_number(first),
        |context| live_roots(context, s.registry),
    );
    let new = s.env.private_context(|context| live_roots(context, s.registry));
    assert_eq(old.root, hash_2([0xa1, 0]));
    assert_eq(new.root, hash_2([0xa2, 0]));
}

#[test(should_fail_with = "registry unset")]
unconstrained fn live_roots_rejects_zero_registry() {
    let s = setup();
    posted_then_anchor(s, s.t0, s.t0 + 1);
    let _ = s.env.private_context(|context| live_roots(context, AztecAddress::zero()));
}

#[test(should_fail_with = "root unset")]
unconstrained fn live_roots_rejects_empty_registry() {
    let s = setup();
    let _ = s.env.private_context(|context| live_roots(context, s.registry));
}

#[test(should_fail_with = "root unset")]
unconstrained fn live_roots_rejects_anchor_after_rotation() {
    let s = setup();
    post_at(s, s.poster, s.t0, 1, 100, s.t0);
    s.env.set_next_block_timestamp(s.t0 + 1);
    s.env.call_public(s.admin, AspRootRegistry::at(s.registry).set_poster(s.admin));
    s.env.mine_block_at(s.t0 + 2);
    let _ = s.env.private_context(|context| live_roots(context, s.registry));
}

#[test]
unconstrained fn live_roots_returns_both_roots() {
    let s = setup();
    post_kept_at(s, s.t0, 1, POOL_ROOT, 0);
    post_kept_at(s, s.t0 + 1, 2, POOL_ROOT + 1, hash_2([POOL_ROOT, 0]));
    s.env.mine_block_at(s.t0 + 2);
    let live = s.env.private_context(|context| live_roots(context, s.registry));
    assert_eq(live.root, hash_2([POOL_ROOT + 1, 0]));
    assert_eq(live.prior_root, hash_2([POOL_ROOT, 0]));
}

// No record ages out: one posted ten years before the anchor still serves.
#[test]
unconstrained fn live_roots_accepts_any_age() {
    let s = setup();
    posted_then_anchor(s, s.t0 - 10, s.t0 + 10 * 365 * 86_400);
    let live = s.env.private_context(|context| live_roots(context, s.registry));
    assert_eq(live.root, hash_2([POOL_ROOT, 0]));
}

#[test(should_fail_with = "Hint values do not match hash")]
unconstrained fn live_roots_rejects_forged_hint() {
    let s = setup();
    post_at(s, s.poster, s.t0, 1, 100, s.t0);
    // Rewrites `prior_root`, the record's last field, alone, leaving the stored hash of the posted record.
    let last = AspRootRegistry::storage_layout().current.slot + (RECORD_FIELDS - 1) as Field;
    s.env.public_context_at(s.registry, |context| context.storage_write(last, 0xbad));
    s.env.mine_block_at(s.t0 + 1);
    let _ = s.env.private_context(|context| live_roots(context, s.registry));
}

// A record whose hash commits to a forged prior serves it: the read proves the stored record, and only
// `post_root` decides what a prior may be.
#[test]
unconstrained fn live_roots_reads_the_prior_the_record_commits_to() {
    let s = setup();
    post_at(s, s.poster, s.t0, 1, 100, s.t0);
    let mut record = current(s);
    record.prior_root = 0xabc;
    forge(s, record);
    s.env.mine_block_at(s.t0 + 1);
    let live = s.env.private_context(|context| live_roots(context, s.registry));
    assert_eq(live.prior_root, 0xabc);
}

#[test]
unconstrained fn live_roots_sets_expiry_anchor_plus_window() {
    let s = setup();
    posted_then_anchor(s, s.t0, s.t0 + 1);
    let expiry = s.env.private_context(|context| {
        let _ = live_roots(context, s.registry);
        context.finish().expiration_timestamp
    });
    assert_eq(expiry, s.t0 + 1 + SPEND_WINDOW);
}

#[test]
unconstrained fn live_roots_keeps_shorter_caller_expiry() {
    let s = setup();
    posted_then_anchor(s, s.t0, s.t0 + 1);
    let expiry = s.env.private_context(|context| {
        context.set_expiration_timestamp(s.t0 + 100);
        let _ = live_roots(context, s.registry);
        context.finish().expiration_timestamp
    });
    assert_eq(expiry, s.t0 + 100);
}

// The spend window the owner set: a protocol choice with a privacy cost, so a change must be deliberate.
#[test]
unconstrained fn spend_window_is_600() {
    assert_eq(SPEND_WINDOW, 600);
}
