use crate::AspRootRegistry::{self, ListSizes, RootPosted, RootRecord};
use crate::test::utils::{
    current, event_logs, POOL_ROOT, POOL_SIZE, post_at, post_kept_at, post_pool_at, post_sized_at, raw_pool_size,
    raw_record, setup, Setup, sizes,
};
use pp_hash::{hash_2, MAX_SUBTREE_DEPTH};

// The most leaves one subtree, and so one list, can hold.
global MAX_SIZE: u32 = 1 << MAX_SUBTREE_DEPTH;

#[test]
unconstrained fn post_root_accepts_first_post() {
    let s = setup();
    post_at(s, s.poster, s.t0, 1, 100, s.t0 - 10);
    assert_eq(
        current(s),
        RootRecord {
            sequence: 1,
            pool_root: POOL_ROOT,
            l1_block: 100,
            root_time: s.t0 - 10,
            root: hash_2([POOL_ROOT, 0]),
            prior_root: 0,
        },
    );
}

// Each post derives `root` from the pool root it carries, joined with 0, so a new pool root moves it.
#[test]
unconstrained fn post_root_sets_root_over_pool_root_and_zero() {
    let s = setup();
    post_pool_at(s, s.poster, s.t0, 1, POOL_ROOT, 100, s.t0);
    assert_eq(current(s).root, hash_2([POOL_ROOT, 0]));
    post_pool_at(s, s.poster, s.t0 + 1, 2, POOL_ROOT + 1, 101, s.t0 + 1);
    assert_eq(current(s).root, hash_2([POOL_ROOT + 1, 0]));
}

#[test(should_fail_with = "not poster")]
unconstrained fn post_root_rejects_non_poster() {
    let mut s = setup();
    let stranger = s.env.create_light_account();
    post_at(s, stranger, s.t0, 1, 100, s.t0);
}

#[test(should_fail_with = "not poster")]
unconstrained fn post_root_rejects_admin_not_poster() {
    let s = setup();
    post_at(s, s.admin, s.t0, 1, 100, s.t0);
}

#[test(should_fail_with = "sequence not next")]
unconstrained fn post_root_rejects_sequence_gap() {
    let s = setup();
    post_at(s, s.poster, s.t0, 2, 100, s.t0);
}

#[test(should_fail_with = "sequence not next")]
unconstrained fn post_root_rejects_repeated_sequence() {
    let s = setup();
    post_at(s, s.poster, s.t0, 1, 100, s.t0);
    post_at(s, s.poster, s.t0 + 1, 1, 101, s.t0 + 1);
}

#[test(should_fail_with = "zero pool root")]
unconstrained fn post_root_rejects_zero_pool_root() {
    let s = setup();
    post_pool_at(s, s.poster, s.t0, 1, 0, 100, s.t0);
}

#[test]
unconstrained fn post_root_stores_sizes() {
    let s = setup();
    post_sized_at(s, s.poster, s.t0, 1, POOL_ROOT, 100, s.t0, 5, 0);
    assert_eq(sizes(s), ListSizes { pool: 5 });
    assert_eq(raw_pool_size(s), 5);
}

// Off-chain readers fetch the record slot by slot, so each field must sit at its declared offset.
#[test]
unconstrained fn post_root_stores_record_fields_in_declared_order() {
    let s = setup();
    post_at(s, s.poster, s.t0, 1, 100, s.t0 - 10);
    assert_eq(
        raw_record(s),
        [1, POOL_ROOT, 100, (s.t0 - 10) as Field, hash_2([POOL_ROOT, 0]), 0],
    );
}

#[test]
unconstrained fn post_root_replaces_sizes() {
    let s = setup();
    post_sized_at(s, s.poster, s.t0, 1, POOL_ROOT, 100, s.t0, 5, 0);
    post_sized_at(s, s.poster, s.t0 + 1, 2, POOL_ROOT + 1, 101, s.t0 + 1, 4, 0);
    assert_eq(sizes(s), ListSizes { pool: 4 });
}

#[test]
unconstrained fn post_root_accepts_sizes_at_limit() {
    let s = setup();
    post_sized_at(s, s.poster, s.t0, 1, POOL_ROOT, 100, s.t0, MAX_SIZE, 0);
    assert_eq(sizes(s), ListSizes { pool: MAX_SIZE });
}

#[test(should_fail_with = "zero pool size")]
unconstrained fn post_root_rejects_zero_pool_size() {
    let s = setup();
    post_sized_at(s, s.poster, s.t0, 1, POOL_ROOT, 100, s.t0, 0, 0);
}

#[test(should_fail_with = "size too large")]
unconstrained fn post_root_rejects_pool_size_past_limit() {
    let s = setup();
    post_sized_at(s, s.poster, s.t0, 1, POOL_ROOT, 100, s.t0, MAX_SIZE + 1, 0);
}

#[test(should_fail_with = "l1 block regressed")]
unconstrained fn post_root_rejects_l1_block_regression() {
    let s = setup();
    post_at(s, s.poster, s.t0, 1, 100, s.t0 - 20);
    post_at(s, s.poster, s.t0 + 1, 2, 99, s.t0);
}

#[test]
unconstrained fn post_root_accepts_repeated_block_same_time() {
    let s = setup();
    post_at(s, s.poster, s.t0, 1, 100, s.t0 - 20);
    post_at(s, s.poster, s.t0 + 300, 2, 100, s.t0 - 20);
    assert_eq(current(s).sequence, 2);
}

#[test(should_fail_with = "new time on same block")]
unconstrained fn post_root_rejects_repeated_block_new_time() {
    let s = setup();
    post_at(s, s.poster, s.t0, 1, 100, s.t0 - 20);
    post_at(s, s.poster, s.t0 + 300, 2, 100, s.t0 + 280);
}

#[test]
unconstrained fn post_root_accepts_equal_root_time_new_block() {
    let s = setup();
    post_at(s, s.poster, s.t0, 1, 100, s.t0 - 20);
    post_at(s, s.poster, s.t0 + 1, 2, 101, s.t0 - 20);
    assert_eq(current(s).l1_block, 101);
}

#[test(should_fail_with = "root time regressed")]
unconstrained fn post_root_rejects_root_time_regression() {
    let s = setup();
    post_at(s, s.poster, s.t0, 1, 100, s.t0 - 20);
    post_at(s, s.poster, s.t0 + 1, 2, 101, s.t0 - 21);
}

#[test]
unconstrained fn post_root_accepts_root_time_now() {
    let s = setup();
    post_at(s, s.poster, s.t0, 1, 100, s.t0);
    assert_eq(current(s).root_time, s.t0);
}

#[test(should_fail_with = "root time in the future")]
unconstrained fn post_root_rejects_future_root_time() {
    let s = setup();
    post_at(s, s.poster, s.t0, 1, 100, s.t0 + 1);
}

// Literal on purpose: the 30-minute lag is protocol, and a test written against the constant moves with it.
#[test]
unconstrained fn post_root_accepts_lag_at_limit() {
    let s = setup();
    post_at(s, s.poster, s.t0, 1, 100, s.t0 - 1800);
    assert_eq(current(s).root_time, s.t0 - 1800);
}

#[test(should_fail_with = "observation too old")]
unconstrained fn post_root_rejects_lag_past_limit() {
    let s = setup();
    post_at(s, s.poster, s.t0, 1, 100, s.t0 - 1801);
}

#[test]
unconstrained fn views_return_constructor_values() {
    let s = setup();
    let r = AspRootRegistry::at(s.registry);
    assert_eq(s.env.view_public(r.get_admin()), s.admin);
    assert_eq(s.env.view_public(r.get_poster()), s.poster);
    assert_eq(current(s), RootRecord { sequence: 0, pool_root: 0, l1_block: 0, root_time: 0, root: 0, prior_root: 0 });
    assert_eq(sizes(s), ListSizes { pool: 0 });
}

#[test]
unconstrained fn post_root_emits_root_posted() {
    let s = setup();
    post_sized_at(s, s.poster, s.t0, 1, 0xa1, 0xc3, s.t0 - 4, 7, 0);
    let logs = event_logs::<RootPosted, 7>(s);
    assert_eq(logs.len(), 1);
    // Literal fields, so a reordered event declaration fails here instead of changing both sides.
    assert_eq(logs.get(0), [1, 0xa1, 0xc3, (s.t0 - 4) as Field, hash_2([0xa1, 0]), 0, 7]);
}

// ─── The prior root ───────────────────────────────────────────────────────

fn r(pool_root: Field) -> Field {
    hash_2([pool_root, 0])
}

/// Posts A, then A's pool root plus one (B) at sequence 2 and the same size, keeping `keep`; returns the
/// prior B left.
unconstrained fn prior_after(s: Setup, keep: Field) -> Field {
    post_kept_at(s, s.t0, 1, POOL_ROOT, 0);
    post_kept_at(s, s.t0 + 1, 2, POOL_ROOT + 1, keep);
    current(s).prior_root
}

#[test]
unconstrained fn post_root_keeps_prior_vouched_for() {
    let s = setup();
    assert_eq(prior_after(s, r(POOL_ROOT)), r(POOL_ROOT));
}

// An equal length does not show that no label left: a swap keeps it. Only the poster can tell, and 0 says
// one did.
#[test]
unconstrained fn post_root_retires_prior_without_keep() {
    let s = setup();
    assert_eq(prior_after(s, 0), 0);
}

// The poster judged its list against another record than the one this post replaces (a rewind swapped
// it): retired, never refused.
#[test]
unconstrained fn post_root_retires_prior_kept_for_another_record() {
    let s = setup();
    assert_eq(prior_after(s, r(POOL_ROOT + 7)), 0);
}

#[test]
unconstrained fn post_root_retires_prior_when_pool_list_shrinks() {
    let s = setup();
    post_kept_at(s, s.t0, 1, POOL_ROOT, 0);
    let keep = r(POOL_ROOT);
    post_sized_at(s, s.poster, s.t0 + 1, 2, POOL_ROOT + 1, 102, s.t0 + 1, POOL_SIZE - 1, keep);
    assert_eq(current(s).prior_root, 0);
}

// A re-post of the same list is no new record for the prior: the live one stays.
#[test]
unconstrained fn post_root_keeps_live_prior_across_same_root() {
    let s = setup();
    let _ = prior_after(s, r(POOL_ROOT));
    post_kept_at(s, s.t0 + 2, 3, POOL_ROOT + 1, r(POOL_ROOT + 1));
    assert_eq(current(s).prior_root, r(POOL_ROOT));
    assert_eq(current(s).root, r(POOL_ROOT + 1));
}

#[test]
unconstrained fn post_root_same_root_without_keep_clears_prior() {
    let s = setup();
    let _ = prior_after(s, r(POOL_ROOT));
    post_kept_at(s, s.t0 + 2, 3, POOL_ROOT + 1, 0);
    assert_eq(current(s).prior_root, 0);
}

#[test]
unconstrained fn post_root_after_reset_has_no_prior() {
    let s = setup();
    let _ = prior_after(s, r(POOL_ROOT));
    s.env.call_public(s.admin, AspRootRegistry::at(s.registry).set_poster(s.poster));
    post_kept_at(s, s.t0 + 3, 4, POOL_ROOT + 2, r(POOL_ROOT + 1));
    assert_eq(current(s).prior_root, 0);
}

#[test(should_fail_with = "size changed under same root")]
unconstrained fn post_root_rejects_pool_size_change_under_same_root() {
    let s = setup();
    post_kept_at(s, s.t0, 1, POOL_ROOT, 0);
    post_sized_at(s, s.poster, s.t0 + 1, 2, POOL_ROOT, 102, s.t0 + 1, POOL_SIZE - 1, 0);
}

#[test]
unconstrained fn post_root_emits_its_prior_root() {
    let s = setup();
    let prior = prior_after(s, r(POOL_ROOT));
    let logs = event_logs::<RootPosted, 7>(s);
    assert_eq(logs.get(0)[5], prior);
    assert_eq(raw_record(s)[5], prior);
}
