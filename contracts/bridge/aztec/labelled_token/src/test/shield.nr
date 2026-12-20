// Shields and the birth notes they create. A contract call's `random` is answered by the TXE
// server, out of `OracleMock`'s reach, so a test reads the secret from the announcement TXE delivers to
// the intake's event store, as the bot does.
use crate::{
    LabelledToken,
    test::{
        paths::{BIRTH_ROOT, POOL_PATHS, POOL_ROOT},
        utils::{
            assert_public_labels, assert_public_logs, balance, event_tag, exit_checked, L, mint, post, post_now,
            public_balance, public_labels, public_note_balance, ragequit, setup, Setup, setup_with_registry, transfer,
            unshield,
        },
    },
};
use asp_registry::{AspRootRegistry, label_check::LabelPath};
use aztec::{
    event::EventSelector,
    protocol::{
        address::AztecAddress,
        constants::{
            DOM_SEP__EVENT_COMMITMENT, DOM_SEP__MESSAGE_NULLIFIER, DOM_SEP__NOTE_NULLIFIER,
            DOM_SEP__PRIVATE_INITIALIZATION_NULLIFIER, DOM_SEP__PROTOCOL_NULLIFIER,
            DOM_SEP__PUBLIC_INITIALIZATION_NULLIFIER, DOM_SEP__SILOED_NULLIFIER,
        },
        hash::compute_siloed_nullifier,
        traits::{FromField, ToField},
    },
    test::helpers::txe_oracles::get_last_tx_effects,
};
use pp_hash::{
    birth::{
        birth_id, birth_label, birth_nullifier, DOM_SEP__PP_BIRTH_ID, DOM_SEP__PP_BIRTH_LABEL,
        DOM_SEP__PP_BIRTH_NULLIFIER,
    },
    hash_1,
    MAX_DEPTH,
};

/// The `from`/`to` a transfer between public and private balances logs for the private side.
global SENTINEL: Field = 0x1ea7e01501975545617c2e694d931cb576b691a4a867fed81ebd3264;

/// `user` holds 50 publicly, unshielded from a pool note.
unconstrained fn funded() -> Setup {
    let s = setup();
    mint(s, s.user, 50, L);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    unshield(s, s.user, 50, L, POOL_PATHS[0]);
    s
}

unconstrained fn shield(s: Setup, amount: u128) {
    shield_to(s, s.user, amount);
}

unconstrained fn shield_to(s: Setup, to: AztecAddress, amount: u128) {
    s.env.call_private(s.user, LabelledToken::at(s.token).shield(to, amount));
}

// aztec-nr keeps its binding to TXE's private-event store crate-private; the sizes are its own.
#[oracle(aztec_txe_getPrivateEvents)]
unconstrained fn private_events(
    selector: EventSelector,
    contract_address: AztecAddress,
    scope: AztecAddress,
) -> BoundedVec<BoundedVec<Field, 10>, 5> {}

pub struct Birth {
    pub label: Field,
    pub secret: Field,
    pub owner: AztecAddress,
    pub amount: u128,
}

/// The announcements `intake` has received, oldest first.
unconstrained fn announcements(s: Setup, intake: AztecAddress) -> BoundedVec<Birth, 5> {
    // A utility call runs the token's sync, which discovers the intake's messages.
    let _ = balance(s, intake);
    let selector = EventSelector::from_signature("BirthAnnouncement(Field,Field,(Field),u128)");
    let raw = private_events(selector, s.token, intake);
    let mut out = BoundedVec::new();
    for i in 0..raw.len() {
        let f = raw.get(i);
        out.push(Birth {
            label: f.get(0),
            secret: f.get(1),
            owner: AztecAddress::from_field(f.get(2)),
            amount: f.get(3) as u128,
        });
    }
    out
}

/// `user` shields `amount`; returns the announcement the setup's intake (`admin`) received.
unconstrained fn born(s: Setup, amount: u128) -> Birth {
    shield(s, amount);
    let births = announcements(s, s.admin);
    births.get(births.len() - 1)
}

/// A one-label birth list beside `POOL_ROOT`: its root is the label's leaf, so the path is the join alone.
fn solo(label: Field) -> (Field, LabelPath) {
    let mut siblings = [0; MAX_DEPTH];
    siblings[0] = POOL_ROOT;
    (hash_1([label]), LabelPath { index: 1, depth: 1, siblings })
}

/// The poster's next post, after every block so far, and an anchor one second later.
unconstrained fn repost(s: Setup, sequence: u64, pool_root: Field, birth_root: Field) {
    let now = s.env.last_block_timestamp() + 10;
    post(s, now, sequence, pool_root, birth_root);
    s.env.mine_block_at(now + 1);
}

unconstrained fn set_intake(s: Setup, intake: AztecAddress) {
    s.env.call_public(s.admin, AspRootRegistry::at(s.registry).set_birth_intake(intake));
}

#[test]
unconstrained fn shield_creates_birth_note() {
    let s = funded();
    shield(s, 40);
    let effects = get_last_tx_effects();
    assert_eq(public_balance(s, s.user), 10);
    let births = announcements(s, s.admin);
    assert_eq(births.len(), 1);
    let b = births.get(0);
    assert((b.owner == s.user) & (b.amount == 40));
    assert_eq(b.label, birth_label(s.token, s.user, 40, b.secret));
    assert_public_labels(s, s.user, [(b.label, 40)]);
    assert_eq(balance(s, s.user), 0);
    let siloed = compute_siloed_nullifier(s.token, birth_nullifier(s.user, b.secret));
    assert(effects.nullifiers.any(|n| n == siloed));
}

// Only the note moves: the debit, the label, the birth nullifier and the announcement name the payer.
#[test]
unconstrained fn shield_to_other_delivers_to_recipient() {
    let mut s = funded();
    let to = s.env.create_light_account();
    shield_to(s, to, 30);
    let effects = get_last_tx_effects();
    let b = announcements(s, s.admin).get(0);
    assert_public_logs(
        s,
        [
            4, s.token.to_field(), event_tag("ShieldDebited(Field,(Field),u128)"), birth_id(b.label, b.secret),
            s.user.to_field(), 30, 4, s.token.to_field(), event_tag("Transfer((Field),(Field),u128)"),
            s.user.to_field(), SENTINEL, 30,
        ],
    );
    assert_eq(public_balance(s, s.user), 20);
    assert((b.owner == s.user) & (b.amount == 30));
    assert_eq(b.label, birth_label(s.token, s.user, 30, b.secret));
    assert_public_labels(s, to, [(b.label, 30)]);
    assert_eq(public_labels(s, s.user).len(), 0);
    let siloed = compute_siloed_nullifier(s.token, birth_nullifier(s.user, b.secret));
    assert(effects.nullifiers.any(|n| n == siloed));
}

#[test(should_fail_with = "zero recipient")]
unconstrained fn shield_failure_zero_recipient() {
    let s = funded();
    shield_to(s, AztecAddress::zero(), 20);
}

#[test(should_fail_with = "invalid recipient")]
unconstrained fn shield_failure_invalid_recipient() {
    let s = funded();
    shield_to(s, AztecAddress::from_field(3), 20);
}

#[test]
unconstrained fn shield_labels_differ_for_identical_shields() {
    let s = funded();
    let (a, b) = (born(s, 20), born(s, 20));
    assert(a.label != b.label);
    assert_eq(public_labels(s, s.user).len(), 2);
    assert_eq(public_note_balance(s, s.user), 40);
}

// A shield cannot draw its own secret twice in TXE, so the repeat is the same nullifier pushed again
// from the token's address.
#[test(should_fail_with = "NullifierLeafValue is not updateable")]
unconstrained fn shield_failure_repeated_secret() {
    let s = funded();
    let b = born(s, 20);
    let repeat = birth_nullifier(s.user, b.secret);
    // The hub's sole-consumer guard pins this test's name, attribute and next statement; change them with its exemption.
    s.env.private_context_at(s.token, |context| context.push_nullifier_unsafe(repeat));
}

#[test(should_fail_with = "zero amount")]
unconstrained fn shield_failure_zero_amount() {
    let s = funded();
    shield(s, 0);
}

#[test(should_fail_with = "birth intake unset")]
unconstrained fn shield_failure_paused_intake() {
    let s = funded();
    set_intake(s, AztecAddress::zero());
    shield(s, 20);
}

#[test(should_fail_with = "invalid intake")]
unconstrained fn shield_failure_invalid_intake() {
    let s = funded();
    set_intake(s, AztecAddress::from_field(3));
    shield(s, 20);
}

#[test(should_fail_with = "registry unset")]
unconstrained fn shield_failure_unset_registry() {
    let s = setup_with_registry(AztecAddress::zero());
    shield(s, 20);
}

// The debit is the token's own step, so nobody can burn another's public balance through it.
#[test(should_fail_with = "Function debit_for_shield can only be called by the same contract")]
unconstrained fn debit_for_shield_failure_not_self() {
    let s = funded();
    s.env.call_public(s.user, LabelledToken::at(s.token).debit_for_shield(s.user, 1, 0));
}

// The label check passes once the root admits the birth, and the transfer still finds no note: protected spends draw
// on `private_balances` alone.
#[test(should_fail_with = "Balance too low")]
unconstrained fn transfer_private_failure_admitted_birth_note() {
    let s = funded();
    let b = born(s, 20);
    let (root, path) = solo(b.label);
    repost(s, 2, POOL_ROOT, root);
    transfer(s, s.user, s.admin, 15, b.label, path);
}

#[test(should_fail_with = "Balance too low")]
unconstrained fn burn_checked_for_exit_failure_admitted_birth_note() {
    let s = funded();
    let b = born(s, 20);
    let (root, path) = solo(b.label);
    repost(s, 2, POOL_ROOT, root);
    exit_checked(s, s.user, 15, b.label, path);
}

#[test(should_fail_with = "NotMember")]
unconstrained fn transfer_private_failure_birth_label_not_yet_approved() {
    let s = funded();
    let b = born(s, 20);
    transfer(s, s.user, s.admin, 20, b.label, solo(b.label).1);
}

// The way out needs no admission: back to the public balance, in parts.
#[test]
unconstrained fn shielded_note_unshields_while_pending() {
    let s = funded();
    let b = born(s, 20);
    s.env.call_private(s.user, LabelledToken::at(s.token).unshield_public_notes(15, b.label));
    assert_public_labels(s, s.user, [(b.label, 5)]);
    s.env.call_private(s.user, LabelledToken::at(s.token).unshield_public_notes(5, b.label));
    assert_eq(public_note_balance(s, s.user), 0);
    assert_eq(public_balance(s, s.user), 50);
}

#[test(should_fail_with = "Balance too low")]
unconstrained fn ragequit_failure_birth_note() {
    let s = funded();
    let b = born(s, 20);
    ragequit(s, s.user, 15, b.label);
}

// An empty birth list's zero root is hashed into the registry root as a sibling, never as a leaf.
#[test(should_fail_with = "NotMember")]
unconstrained fn check_failure_empty_birth_list() {
    let s = funded();
    let b = born(s, 20);
    repost(s, 2, POOL_ROOT, 0);
    transfer(s, s.user, s.admin, 20, b.label, solo(b.label).1);
}

// A birth label the poster lists in the pool subtree passes the check through a pool-side path, and the transfer still
// finds no note to spend.
#[test(should_fail_with = "Balance too low")]
unconstrained fn transfer_private_failure_birth_note_pool_path() {
    let s = funded();
    let b = born(s, 20);
    let mut siblings = [0; MAX_DEPTH];
    siblings[0] = BIRTH_ROOT;
    repost(s, 2, hash_1([b.label]), BIRTH_ROOT);
    transfer(s, s.user, s.admin, 20, b.label, LabelPath { index: 0, depth: 1, siblings });
}

// The birth nullifier shares the token's nullifier space with every protocol and aztec-nr nullifier.
#[test]
fn birth_separators_distinct_from_aztec_nr() {
    let ours = [DOM_SEP__PP_BIRTH_LABEL, DOM_SEP__PP_BIRTH_NULLIFIER, DOM_SEP__PP_BIRTH_ID];
    let theirs = [
        DOM_SEP__NOTE_NULLIFIER,
        DOM_SEP__SILOED_NULLIFIER,
        DOM_SEP__MESSAGE_NULLIFIER,
        DOM_SEP__EVENT_COMMITMENT,
        DOM_SEP__PROTOCOL_NULLIFIER,
        DOM_SEP__PRIVATE_INITIALIZATION_NULLIFIER,
        DOM_SEP__PUBLIC_INITIALIZATION_NULLIFIER,
        // aztec-nr's own, crate-private upstream (v6.0.0 `test/domain_separators.nr`): initialization,
        // constrained message, single-use claim, tx and authwit nullifiers, and note randomness.
        1653084894,
        3723577546,
        1465998995,
        1025801951,
        1239150694,
        2943528854,
    ];
    for i in 0..ours.len() {
        for j in 0..ours.len() {
            assert((i == j) | (ours[i] != ours[j]));
        }
        for j in 0..theirs.len() {
            assert(ours[i] != theirs[j]);
        }
    }
}

// The public debit logs the birth id the bot approves the label by, then the transfer into private.
#[test]
unconstrained fn shield_debit_logs_the_birth() {
    let s = funded();
    shield(s, 40);
    let b = announcements(s, s.admin).get(0);
    assert_public_logs(
        s,
        [
            4, s.token.to_field(), event_tag("ShieldDebited(Field,(Field),u128)"), birth_id(b.label, b.secret),
            s.user.to_field(), 40, 4, s.token.to_field(), event_tag("Transfer((Field),(Field),u128)"),
            s.user.to_field(), SENTINEL, 40,
        ],
    );
}
