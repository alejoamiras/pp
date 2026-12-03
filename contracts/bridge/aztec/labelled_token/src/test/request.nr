// Payment requests: a note under a new birth label that the recipient opens in private and any holder of its code pays,
// once, with an amount from its public balance.
use crate::{
    LabelledToken,
    note::PartialLabelledNote,
    test::{
        paths::{BIRTH_ROOT, POOL_PATHS, POOL_ROOT},
        utils::{
            assert_labels, assert_public_logs, balance, event_tag, exit_checked, L, labels, mint, post, post_now,
            public_balance, ragequit, setup, Setup, transfer, unshield,
        },
    },
};
use asp_registry::{AspRootRegistry, label_check::LabelPath};
use aztec::{
    event::EventSelector,
    note::partial_note::{DOM_SEP__NOTE_COMPLETION_LOG_TAG, DOM_SEP__PARTIAL_NOTE_COMMITMENT},
    protocol::{
        address::AztecAddress,
        constants::{
            DOM_SEP__EVENT_COMMITMENT, DOM_SEP__MESSAGE_NULLIFIER, DOM_SEP__NON_INTERACTIVE_HANDSHAKE_LOG_TAG,
            DOM_SEP__NOTE_HASH, DOM_SEP__NOTE_NULLIFIER, DOM_SEP__PARTIAL_NOTE_VALIDITY_COMMITMENT,
            DOM_SEP__SILOED_NULLIFIER,
        },
        hash::{compute_log_tag, compute_siloed_nullifier, compute_siloed_private_log_first_field},
        traits::{FromField, ToField},
    },
    standard_addresses::STANDARD_HANDSHAKE_REGISTRY_ADDRESS,
    test::helpers::txe_oracles::{get_last_tx_effects, TxEffects},
};
use pp_hash::{
    birth::{
        DOM_SEP__PP_BIRTH_ID, DOM_SEP__PP_BIRTH_LABEL, DOM_SEP__PP_BIRTH_NULLIFIER, DOM_SEP__PP_REQUEST_COMPLETION,
        DOM_SEP__PP_REQUEST_KEY, DOM_SEP__PP_REQUEST_LABEL, DOM_SEP__PP_REQUEST_NULLIFIER,
        DOM_SEP__PP_REQUEST_VALIDITY, note_commitment, request_key_hash, request_label, request_nullifier,
    },
    hash_1,
    MAX_DEPTH,
};

global SENTINEL: Field = 0x1ea7e01501975545617c2e694d931cb576b691a4a867fed81ebd3264;

#[oracle(aztec_txe_getPrivateEvents)]
unconstrained fn private_events(
    selector: EventSelector,
    contract_address: AztecAddress,
    scope: AztecAddress,
) -> BoundedVec<BoundedVec<Field, 10>, 5> {}

/// What the intake learns.
pub struct Announcement {
    pub label: Field,
    pub secret: Field,
    pub key_hash: Field,
    pub commitment: Field,
}

/// What the recipient hands a payer, and the label and randomness it keeps to itself.
pub struct Code {
    pub commitment: Field,
    pub key: Field,
    pub label: Field,
    pub randomness: Field,
}

/// `s.user` holds 50 publicly; `recipient` is a fresh account with nothing.
unconstrained fn funded() -> (Setup, AztecAddress) {
    let mut s = setup();
    mint(s, s.user, 50, L);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    unshield(s, s.user, 50, L, POOL_PATHS[0]);
    let recipient = s.env.create_light_account();
    (s, recipient)
}

/// `recipient` opens a request; returns the code its `RequestOpened` carries.
unconstrained fn open(s: Setup, recipient: AztecAddress) -> Code {
    let commitment = s.env.call_private(recipient, LabelledToken::at(s.token).open_request());
    let codes = codes_of(s, recipient);
    let code = codes.get(codes.len() - 1);
    assert_eq(code.commitment, commitment);
    code
}

unconstrained fn pay(s: Setup, payer: AztecAddress, code: Code, amount: u128) {
    s.env.call_private(payer, LabelledToken::at(s.token).pay_request(code.commitment, code.key, amount));
}

unconstrained fn codes_of(s: Setup, owner: AztecAddress) -> BoundedVec<Code, 5> {
    let _ = balance(s, owner);
    let raw = private_events(EventSelector::from_signature("RequestOpened(Field,Field,Field,Field)"), s.token, owner);
    let mut out = BoundedVec::new();
    for i in 0..raw.len() {
        let f = raw.get(i);
        assert_eq(f.len(), 4);
        out.push(Code { commitment: f.get(0), key: f.get(1), label: f.get(2), randomness: f.get(3) });
    }
    out
}

/// The request announcements the intake (`s.admin`) has received, oldest first.
unconstrained fn announcements(s: Setup) -> BoundedVec<Announcement, 5> {
    let _ = balance(s, s.admin);
    let selector = EventSelector::from_signature("RequestAnnouncement(Field,Field,Field,Field)");
    let raw = private_events(selector, s.token, s.admin);
    let mut out = BoundedVec::new();
    for i in 0..raw.len() {
        let f = raw.get(i);
        assert_eq(f.len(), 4);
        out.push(Announcement { label: f.get(0), secret: f.get(1), key_hash: f.get(2), commitment: f.get(3) });
    }
    out
}

/// A second payer, `payer`, holding 20 publicly.
unconstrained fn second_payer(mut s: Setup) -> AztecAddress {
    let payer = s.env.create_light_account();
    mint(s, payer, 20, L);
    unshield(s, payer, 20, L, POOL_PATHS[0]);
    payer
}

unconstrained fn set_intake(s: Setup, intake: AztecAddress) {
    s.env.call_public(s.admin, AspRootRegistry::at(s.registry).set_birth_intake(intake));
}

/// A one-label birth list beside `POOL_ROOT`: its root is the label's leaf, so the path is the join alone.
fn solo(label: Field) -> (Field, LabelPath) {
    let mut siblings = [0; MAX_DEPTH];
    siblings[0] = POOL_ROOT;
    (hash_1([label]), LabelPath { index: 1, depth: 1, siblings })
}

unconstrained fn repost(s: Setup, sequence: u64, birth_root: Field) {
    let now = s.env.last_block_timestamp() + 10;
    post(s, now, sequence, POOL_ROOT, birth_root);
    s.env.mine_block_at(now + 1);
}

/// `recipient` holds `(label, 30)` from a request `s.user` paid; the registry's root does not admit it yet.
unconstrained fn paid() -> (Setup, AztecAddress, Announcement) {
    let (s, recipient) = funded();
    let code = open(s, recipient);
    let r = announcements(s).get(0);
    assert_eq(r.commitment, code.commitment);
    pay(s, s.user, code, 30);
    (s, recipient, r)
}

// The commitment binds the recipient and the label in private. The announcement carries the label, its
// secret, the key's hash and the commitment, never the key; it rides the recipient's handshake with the
// intake, whose note names the recipient and links its requests. Nothing is spendable yet.
#[test]
unconstrained fn open_request_commits_and_announces() {
    let (s, recipient) = funded();
    // The first announcement to the intake also writes the pair's handshake note.
    let _ = open(s, recipient);
    let code = open(s, recipient);
    let effects = get_last_tx_effects();
    let r = announcements(s).get(1);
    assert_eq(r.label, request_label(s.token, r.secret));
    assert_eq(r.commitment, code.commitment);
    assert_eq(r.key_hash, request_key_hash(code.key));
    assert_eq(r.label, code.label);
    assert(r.label != announcements(s).get(0).label);
    // No note hash and no public log: only nullifiers and encrypted logs leave the creation.
    assert_eq(effects.note_hashes.len(), 0);
    assert_public_logs(s, []);
    let birth = compute_siloed_nullifier(s.token, request_nullifier(r.secret));
    assert(effects.nullifiers.any(|n| n == birth));
    let validity = PartialLabelledNote { commitment: code.commitment }.validity(r.key_hash, s.admin);
    assert(effects.nullifiers.any(|n| n == compute_siloed_nullifier(s.token, validity)));
    assert_eq(balance(s, recipient), 0);
    assert_eq(labels(s, recipient).len(), 0);
    // The intake never receives the code.
    assert_eq(codes_of(s, s.admin).len(), 0);
}

/// Whether any private log in `effects` carries the non-interactive handshake tag addressed to `to`.
unconstrained fn handshake_tagged(effects: TxEffects, to: AztecAddress) -> bool {
    let raw = compute_log_tag(to.to_field(), DOM_SEP__NON_INTERACTIVE_HANDSHAKE_LOG_TAG);
    let siloed = compute_siloed_private_log_first_field(STANDARD_HANDSHAKE_REGISTRY_ADDRESS, raw);
    effects.private_logs.any(|log| (log.len() != 0) & ((log.get(0) == raw) | (log.get(0) == siloed)))
}

// A fresh account's first opening announces a handshake to the intake, whose address is public, and none
// to its owner: a handshake's tag derives from its recipient's address alone, so a code holder who finds
// the opening could test candidate owners against it.
#[test]
unconstrained fn open_request_first_opening_tags_no_owner_handshake() {
    let (s, recipient) = funded();
    let code = open(s, recipient);
    let effects = get_last_tx_effects();
    assert(handshake_tagged(effects, s.admin));
    assert(!handshake_tagged(effects, recipient));
    assert_eq(code.label, announcements(s).get(0).label);
}

// The payer sets only the amount; the note lands under the label committed in private.
/// The opening the recipient reads back recomputes its commitment for the recipient, and for no other address.
#[test]
unconstrained fn open_request_event_opens_its_commitment_for_its_recipient() {
    let (s, recipient) = funded();
    let code = open(s, recipient);
    assert_eq(note_commitment(recipient, code.label, code.randomness), code.commitment);
    assert(note_commitment(AztecAddress::from_field(51), code.label, code.randomness) != code.commitment);
}

#[test]
unconstrained fn pay_request_lands_under_the_committed_label() {
    let (s, recipient, r) = paid();
    assert_eq(public_balance(s, s.user), 20);
    assert_labels(s, recipient, [(r.label, 30)]);
    assert_eq(announcements(s).len(), 1);
}

// The payment's public effects name the payer, the amount and the commitment, never the recipient, the
// label or the key; the opening's validity nullifier, which would find the opening, is never recomputed.
#[test]
unconstrained fn pay_request_reveals_payer_amount_and_commitment_only() {
    let (s, recipient) = funded();
    let code = open(s, recipient);
    pay(s, s.user, code, 30);
    let effects = get_last_tx_effects();
    let slot = LabelledToken::storage_layout().private_balances.slot;
    let c = code.commitment;
    assert_public_logs(
        s,
        [
            3, s.token.to_field(), compute_log_tag(c, DOM_SEP__NOTE_COMPLETION_LOG_TAG), slot, 30, 4,
            s.token.to_field(), event_tag("RequestPaid(Field,(Field),u128)"), c, s.user.to_field(), 30, 4,
            s.token.to_field(), event_tag("Transfer((Field),(Field),u128)"), s.user.to_field(), SENTINEL, 30,
        ],
    );
    let done = compute_siloed_nullifier(s.token, PartialLabelledNote { commitment: c }.completion_nullifier());
    assert(effects.nullifiers.any(|n| n == done));
    let r = announcements(s).get(0);
    let validity = PartialLabelledNote { commitment: c }.validity(r.key_hash, s.admin);
    let hidden = [r.label, recipient.to_field(), code.key, validity].map(|x| compute_siloed_nullifier(s.token, x));
    assert(!effects.nullifiers.any(|n| hidden.any(|h| n == h)));
}

// The code is a bearer instrument: any holder pays from its own public balance.
#[test]
unconstrained fn pay_request_by_any_code_holder() {
    let (s, recipient) = funded();
    let code = open(s, recipient);
    let other = second_payer(s);
    pay(s, other, code, 15);
    assert_eq(public_balance(s, other), 5);
    assert_eq(balance(s, recipient), 15);
}

// A request is paid once.
#[test(should_fail_with = "Attempted to emit duplicate siloed nullifier")]
unconstrained fn pay_request_failure_second_payment() {
    let (s, recipient) = funded();
    let code = open(s, recipient);
    pay(s, s.user, code, 30);
    pay(s, s.user, code, 1);
}

// Without the key, nobody pays, even knowing the commitment from the chain.
#[test(should_fail_with = "reading an unknown nullifier")]
unconstrained fn pay_request_failure_wrong_key() {
    let (s, recipient) = funded();
    let code = open(s, recipient);
    pay(s, s.user, Code { commitment: code.commitment, key: code.key + 1, label: code.label, randomness: code.randomness }, 30);
}

// The payer cannot steer the note to another label or owner: any other commitment is unknown.
#[test(should_fail_with = "reading an unknown nullifier")]
unconstrained fn pay_request_failure_forged_commitment() {
    let (s, recipient) = funded();
    let code = open(s, recipient);
    pay(s, s.user, Code { commitment: code.commitment + 1, key: code.key, label: code.label, randomness: code.randomness }, 30);
}

// A payment after the intake rotates would land a label the new intake never heard of: it is refused.
#[test(should_fail_with = "reading an unknown nullifier")]
unconstrained fn pay_request_failure_after_intake_rotation() {
    let (s, recipient) = funded();
    let code = open(s, recipient);
    set_intake(s, s.poster);
    pay(s, s.user, code, 30);
}

#[test(should_fail_with = "birth intake unset")]
unconstrained fn pay_request_failure_while_paused() {
    let (s, recipient) = funded();
    let code = open(s, recipient);
    set_intake(s, AztecAddress::zero());
    pay(s, s.user, code, 30);
}

#[test(should_fail_with = "zero amount")]
unconstrained fn pay_request_failure_zero_amount() {
    let (s, recipient) = funded();
    let code = open(s, recipient);
    pay(s, s.user, code, 0);
}

#[test(should_fail_with = "Balance too low")]
unconstrained fn pay_request_failure_payer_short() {
    let (s, recipient) = funded();
    let code = open(s, recipient);
    pay(s, s.user, code, 51);
}

// The public step is the token's own, so nobody completes a request without its key.
#[test(should_fail_with = "Function finish_pay_request can only be called by the same contract")]
unconstrained fn finish_pay_request_failure_not_self() {
    let (s, recipient) = funded();
    let code = open(s, recipient);
    s.env.call_public(s.user, LabelledToken::at(s.token).finish_pay_request(code.commitment, s.user, 30, s.admin));
}

// A request is a birth, so a paused intake refuses it as it refuses a shield.
#[test(should_fail_with = "birth intake unset")]
unconstrained fn open_request_failure_paused_intake() {
    let (s, recipient) = funded();
    set_intake(s, AztecAddress::zero());
    let _ = open(s, recipient);
}

// Until the registry's root admits the label, the note can only leave.
#[test(should_fail_with = "NotMember")]
unconstrained fn paid_note_failure_transfer_before_admission() {
    let (s, recipient, r) = paid();
    transfer(s, recipient, s.admin, 10, r.label, solo(r.label).1);
}

#[test]
unconstrained fn paid_note_ragequits_before_admission() {
    let (s, recipient, r) = paid();
    ragequit(s, recipient, 30, r.label);
    assert_eq(balance(s, recipient), 0);
}

/// As `paid`, with the registry's root admitting the request's label.
unconstrained fn admitted() -> (Setup, AztecAddress, Announcement, LabelPath) {
    let (s, recipient, r) = paid();
    let (root, path) = solo(r.label);
    repost(s, 2, root);
    (s, recipient, r, path)
}

// Once admitted, the completed note itself transfers, unshields and exits under the label check.
#[test]
unconstrained fn paid_note_transfers_once_admitted() {
    let (s, recipient, r, path) = admitted();
    transfer(s, recipient, s.admin, 10, r.label, path);
    assert_labels(s, s.admin, [(r.label, 10)]);
    assert_labels(s, recipient, [(r.label, 20)]);
}

#[test]
unconstrained fn paid_note_unshields_once_admitted() {
    let (s, recipient, r, path) = admitted();
    unshield(s, recipient, 30, r.label, path);
    assert_eq(public_balance(s, recipient), 30);
    assert_eq(balance(s, recipient), 0);
}

#[test]
unconstrained fn paid_note_exits_checked_once_admitted() {
    let (s, recipient, r, path) = admitted();
    exit_checked(s, recipient, 30, r.label, path);
    assert_eq(balance(s, recipient), 0);
}

/// `recipient` splits the paid note into eight notes of 1 and one of 22, all under its label.
unconstrained fn nine_notes() -> (Setup, AztecAddress, Announcement, LabelPath) {
    let (s, recipient, r, path) = admitted();
    for _ in 0..8 {
        transfer(s, recipient, recipient, 1, r.label, path);
    }
    assert_labels(s, recipient, [(r.label, 30)]);
    (s, recipient, r, path)
}

// The eight-note cap holds for the paid label; its notes after the first split are ordinary change.
#[test]
unconstrained fn paid_note_spend_within_eight_notes() {
    let (s, recipient, r, path) = nine_notes();
    transfer(s, recipient, s.admin, 29, r.label, path);
    assert_eq(balance(s, recipient), 1);
}

#[test(should_fail_with = "Balance too low")]
unconstrained fn paid_note_failure_spend_of_nine_notes() {
    let (s, recipient, r, path) = nine_notes();
    transfer(s, recipient, s.admin, 30, r.label, path);
}

// Every nullifier the token pushes for a request lives in its own domain.
#[test]
fn request_separators_distinct() {
    let ours = [
        DOM_SEP__PP_REQUEST_LABEL,
        DOM_SEP__PP_REQUEST_NULLIFIER,
        DOM_SEP__PP_REQUEST_KEY,
        DOM_SEP__PP_REQUEST_VALIDITY,
        DOM_SEP__PP_REQUEST_COMPLETION,
    ];
    let theirs = [
        DOM_SEP__PP_BIRTH_LABEL,
        DOM_SEP__PP_BIRTH_NULLIFIER,
        DOM_SEP__PP_BIRTH_ID,
        DOM_SEP__PARTIAL_NOTE_COMMITMENT,
        DOM_SEP__PARTIAL_NOTE_VALIDITY_COMMITMENT,
        DOM_SEP__NOTE_COMPLETION_LOG_TAG,
        DOM_SEP__NOTE_HASH,
        DOM_SEP__NOTE_NULLIFIER,
        DOM_SEP__SILOED_NULLIFIER,
        DOM_SEP__MESSAGE_NULLIFIER,
        DOM_SEP__EVENT_COMMITMENT,
    ];
    for i in 0..ours.len() {
        for j in 0..ours.len() {
            assert((i == j) | (ours[i] != ours[j]));
        }
        for k in 0..theirs.len() {
            assert(ours[i] != theirs[k]);
        }
    }
}
