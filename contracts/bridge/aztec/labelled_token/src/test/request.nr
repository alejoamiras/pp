// Payment requests: a note under a new birth label that the recipient opens in private and any holder of its code pays,
// once, with an amount from its public balance. The opening sends the intake nothing: its label derives from an ECDH
// between a fresh key `E` and the intake's address, and the intake derives it from the payment's `E.x`.
use crate::{
    LabelledToken,
    note::PartialLabelledNote,
    test::{
        paths::{BIRTH_ROOT, POOL_PATHS, POOL_ROOT},
        utils::{
            assert_public_labels, assert_public_logs, balance, event_tag, exit_checked, L, labels, mint, post, post_now,
            public_balance, public_labels, public_note_balance, ragequit, setup, Setup, transfer, unshield,
        },
    },
};
use asp_registry::{AspRootRegistry, label_check::LabelPath};
use aztec::{
    event::EventSelector,
    messages::delivery::handshake::{
        forgery_protected_eph_pk, GET_NON_INTERACTIVE_HANDSHAKES_SELECTOR, HandshakePage, MAX_HANDSHAKES_PER_PAGE,
    },
    note::partial_note::{DOM_SEP__NOTE_COMPLETION_LOG_TAG, DOM_SEP__PARTIAL_NOTE_COMMITMENT},
    oracle::{call_utility_function::call_utility_function, shared_secret::get_shared_secret},
    protocol::{
        address::AztecAddress,
        constants::{
            DOM_SEP__CONSTRAINED_MSG_LOG_TAG, DOM_SEP__EVENT_COMMITMENT, DOM_SEP__MESSAGE_NULLIFIER,
            DOM_SEP__NON_INTERACTIVE_HANDSHAKE_LOG_TAG, DOM_SEP__NOTE_HASH, DOM_SEP__NOTE_NULLIFIER,
            DOM_SEP__PARTIAL_NOTE_VALIDITY_COMMITMENT, DOM_SEP__SILOED_NULLIFIER,
        },
        hash::{compute_log_tag, compute_siloed_nullifier, compute_siloed_private_log_first_field, poseidon2_hash},
        traits::{Deserialize, FromField, ToField},
    },
    standard_addresses::STANDARD_HANDSHAKE_REGISTRY_ADDRESS,
    test::helpers::txe_oracles::{get_last_tx_effects, TxEffects},
};
use pp_hash::{
    birth::{
        DOM_SEP__PP_BIRTH_ID, DOM_SEP__PP_BIRTH_LABEL, DOM_SEP__PP_BIRTH_NULLIFIER, DOM_SEP__PP_REQUEST_COMPLETION,
        DOM_SEP__PP_REQUEST_EPHEMERAL, DOM_SEP__PP_REQUEST_KEY, DOM_SEP__PP_REQUEST_LABEL,
        DOM_SEP__PP_REQUEST_NULLIFIER, DOM_SEP__PP_REQUEST_SEALED_VALIDITY, DOM_SEP__PP_REQUEST_SECRET,
        DOM_SEP__PP_REQUEST_VALIDITY, note_commitment, request_ephemeral_nullifier, request_key_hash,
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

/// What the recipient hands a payer (`commitment`, `key`, `eph_x`), and the label and randomness it keeps to itself.
pub struct Code {
    pub commitment: Field,
    pub key: Field,
    pub label: Field,
    pub randomness: Field,
    pub eph_x: Field,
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
    s.env.call_private(payer, LabelledToken::at(s.token).pay_request(code.commitment, code.key, code.eph_x, amount));
}

unconstrained fn codes_of(s: Setup, owner: AztecAddress) -> BoundedVec<Code, 5> {
    let _ = balance(s, owner);
    let raw = private_events(
        EventSelector::from_signature("RequestOpened(Field,Field,Field,Field,Field)"),
        s.token,
        owner,
    );
    let mut out = BoundedVec::new();
    for i in 0..raw.len() {
        let f = raw.get(i);
        assert_eq(f.len(), 5);
        out.push(Code { commitment: f.get(0), key: f.get(1), label: f.get(2), randomness: f.get(3), eph_x: f.get(4) });
    }
    out
}

/// The label `holder` derives from a payment's `eph_x` with its own address secret, through the token's view.
unconstrained fn derived_label(s: Setup, holder: AztecAddress, eph_x: Field) -> Field {
    s.env.execute_utility(LabelledToken::at(s.token).request_label_of(holder, eph_x))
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

/// `recipient` holds `(label, 30)` from a request `s.user` paid, `label` as the intake derives it from the payment;
/// the registry's root does not admit it yet.
unconstrained fn paid() -> (Setup, AztecAddress, Field) {
    let (s, recipient) = funded();
    let code = open(s, recipient);
    pay(s, s.user, code, 30);
    (s, recipient, derived_label(s, s.admin, code.eph_x))
}

// The commitment binds the recipient and the label in private, and the opening sends the intake nothing: no event,
// no code, and no nullifier over `E.x`, which the payment reveals. Nothing is spendable yet.
#[test]
unconstrained fn open_request_commits_and_announces_nothing() {
    let (s, recipient) = funded();
    let first = open(s, recipient);
    let code = open(s, recipient);
    let effects = get_last_tx_effects();
    assert(code.label != first.label);
    assert(code.eph_x != first.eph_x);
    // No note hash and no public log: only nullifiers and encrypted logs leave the creation.
    assert_eq(effects.note_hashes.len(), 0);
    assert_public_logs(s, []);
    let validity = PartialLabelledNote { commitment: code.commitment }.validity(
        request_key_hash(code.key),
        s.admin,
        code.eph_x,
    );
    assert(effects.nullifiers.any(|n| n == compute_siloed_nullifier(s.token, validity)));
    let ephemeral = compute_siloed_nullifier(s.token, request_ephemeral_nullifier(code.eph_x));
    assert(!effects.nullifiers.any(|n| n == ephemeral));
    assert_eq(balance(s, recipient), 0);
    assert_eq(labels(s, recipient).len(), 0);
    assert_eq(public_labels(s, recipient).len(), 0);
    // The intake never receives the code, and has no handshake to scan.
    assert_eq(codes_of(s, s.admin).len(), 0);
    assert_eq(intake_secrets(s).len(), 0);
}

/// Whether any private log in `effects` carries the non-interactive handshake tag addressed to `to`.
unconstrained fn handshake_tagged(effects: TxEffects, to: AztecAddress) -> bool {
    let raw = compute_log_tag(to.to_field(), DOM_SEP__NON_INTERACTIVE_HANDSHAKE_LOG_TAG);
    let siloed = compute_siloed_private_log_first_field(STANDARD_HANDSHAKE_REGISTRY_ADDRESS, raw);
    effects.private_logs.any(|log| (log.len() != 0) & ((log.get(0) == raw) | (log.get(0) == siloed)))
}

// A fresh account's first opening announces no handshake, to the intake or to its owner: a handshake's tag derives
// from its recipient's address alone, so a code holder who finds the opening could test candidates against it.
#[test]
unconstrained fn open_request_first_opening_tags_no_handshake() {
    let (s, recipient) = funded();
    let _ = open(s, recipient);
    let effects = get_last_tx_effects();
    assert(!handshake_tagged(effects, s.admin));
    assert(!handshake_tagged(effects, recipient));
}

/// The token-siloed secret of every handshake the intake (`s.admin`) has discovered, as its own sync derives them.
unconstrained fn intake_secrets(s: Setup) -> BoundedVec<Field, MAX_HANDSHAKES_PER_PAGE> {
    let _ = balance(s, s.admin);
    s.env.utility_context_at(
        s.token,
        |_| {
            let page: HandshakePage = Deserialize::deserialize(call_utility_function(
                STANDARD_HANDSHAKE_REGISTRY_ADDRESS,
                GET_NON_INTERACTIVE_HANDSHAKES_SELECTOR,
                [s.admin.to_field(), 0],
            ));
            assert(page.total_count <= MAX_HANDSHAKES_PER_PAGE);
            let point = s.admin.to_address_point().unwrap().inner;
            let mut out = BoundedVec::new();
            for i in 0..page.items.len() {
                let eph_pk = forgery_protected_eph_pk(page.items.get(i).eph_pk, point);
                out.push(get_shared_secret(s.admin, eph_pk, s.token).unwrap());
            }
            out
        },
    )
}

/// How many indices of a tag sequence the checks below probe.
global PROBE: u32 = 4;

/// Whether a private log in `effects` carries the token's constrained tag at some index below `PROBE` of `secret`.
unconstrained fn on_sequence(s: Setup, effects: TxEffects, secret: Field) -> bool {
    let mut found = false;
    for i in 0..PROBE {
        let raw = compute_log_tag(poseidon2_hash([secret, i as Field]), DOM_SEP__CONSTRAINED_MSG_LOG_TAG);
        let siloed = compute_siloed_private_log_first_field(s.token, raw);
        found |= effects.private_logs.any(|log| (log.len() != 0) & ((log.get(0) == raw) | (log.get(0) == siloed)));
    }
    found
}

// An account that opens a request, shields, then opens another: the intake finds the shield's announcement, which
// names the payer, on one handshake's tag sequence, and neither opening carries a tag of that sequence, so the
// intake cannot tie either request to the payer.
#[test]
unconstrained fn open_request_shares_no_tag_sequence_with_a_shield() {
    let (s, _) = funded();
    let _ = open(s, s.user);
    let before = get_last_tx_effects();
    s.env.call_private(s.user, LabelledToken::at(s.token).shield(s.user, 10));
    let shielded = get_last_tx_effects();
    let _ = open(s, s.user);
    let after = get_last_tx_effects();
    let secrets = intake_secrets(s);
    let mut shield_found = false;
    for h in 0..secrets.len() {
        if on_sequence(s, shielded, secrets.get(h)) {
            shield_found = true;
            assert(!on_sequence(s, before, secrets.get(h)), "an opening before the shield is on its tag sequence");
            assert(!on_sequence(s, after, secrets.get(h)), "an opening after the shield is on its tag sequence");
        }
    }
    // The probe finds the shield's announcement, so the checks above are not vacuous.
    assert(shield_found);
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

// The intake derives the note's label from the payment's `E.x` and its own address secret; another account derives
// another label.
#[test]
unconstrained fn pay_request_lands_under_the_label_the_intake_derives() {
    let (s, recipient) = funded();
    let code = open(s, recipient);
    pay(s, s.user, code, 30);
    assert_eq(public_balance(s, s.user), 20);
    assert_eq(derived_label(s, s.admin, code.eph_x), code.label);
    assert(derived_label(s, s.user, code.eph_x) != code.label);
    assert_public_labels(s, recipient, [(code.label, 30)]);
    assert_eq(balance(s, recipient), 0);
}

// The payment's public effects name the payer, the amount, the commitment and `E.x`, never the recipient, the label or
// the key; the opening's validity nullifier, which would find the opening, is never recomputed.
#[test]
unconstrained fn pay_request_reveals_payer_amount_commitment_and_ephemeral_key_only() {
    let (s, recipient) = funded();
    let code = open(s, recipient);
    pay(s, s.user, code, 30);
    let effects = get_last_tx_effects();
    let slot = LabelledToken::storage_layout().public_notes.slot;
    let c = code.commitment;
    assert_public_logs(
        s,
        [
            3, s.token.to_field(), compute_log_tag(c, DOM_SEP__NOTE_COMPLETION_LOG_TAG), slot, 30, 6,
            s.token.to_field(), event_tag("RequestPaid(Field,(Field),u128,Field,(Field))"), c, s.user.to_field(),
            30, code.eph_x, s.admin.to_field(), 4, s.token.to_field(), event_tag("Transfer((Field),(Field),u128)"),
            s.user.to_field(), SENTINEL, 30,
        ],
    );
    let done = compute_siloed_nullifier(s.token, PartialLabelledNote { commitment: c }.completion_nullifier());
    assert(effects.nullifiers.any(|n| n == done));
    let ephemeral = compute_siloed_nullifier(s.token, request_ephemeral_nullifier(code.eph_x));
    assert(effects.nullifiers.any(|n| n == ephemeral));
    let validity = PartialLabelledNote { commitment: c }.validity(request_key_hash(code.key), s.admin, code.eph_x);
    let hidden = [code.label, recipient.to_field(), code.key, validity].map(|x| compute_siloed_nullifier(s.token, x));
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
    assert_eq(public_note_balance(s, recipient), 15);
}

// A request is paid once.
#[test(should_fail_with = "Attempted to emit duplicate siloed nullifier")]
unconstrained fn pay_request_failure_second_payment() {
    let (s, recipient) = funded();
    let code = open(s, recipient);
    pay(s, s.user, code, 30);
    pay(s, s.user, code, 1);
}

// An opener that reuses `E` across two commitments repeats the label; only one of them is paid. The test pushes the
// second opening's validity nullifier as the token, as a modified prover's opening would.
#[test(should_fail_with = "Attempted to emit duplicate siloed nullifier")]
unconstrained fn pay_request_failure_second_payment_under_one_ephemeral_key() {
    let (s, recipient) = funded();
    let code = open(s, recipient);
    let twin = Code {
        commitment: note_commitment(recipient, code.label, code.randomness + 1),
        key: code.key + 1,
        label: code.label,
        randomness: code.randomness + 1,
        eph_x: code.eph_x,
    };
    let twin_validity = PartialLabelledNote { commitment: twin.commitment }.validity(
        request_key_hash(twin.key),
        s.admin,
        twin.eph_x,
    );
    // The hub's sole-consumer guard pins this test's name, attribute and next statement; change them with its exemption.
    s.env.private_context_at(s.token, |context| context.push_nullifier_unsafe(twin_validity));
    pay(s, s.user, twin, 10);
    pay(s, s.user, code, 10);
}

// Without the key, nobody pays, even knowing the commitment from the chain.
#[test(should_fail_with = "reading an unknown nullifier")]
unconstrained fn pay_request_failure_wrong_key() {
    let (s, recipient) = funded();
    let mut code = open(s, recipient);
    code.key += 1;
    pay(s, s.user, code, 30);
}

// The payer cannot name another `E.x`: the intake would derive a label no note carries, and the payment would spend
// the `E.x` of another request.
#[test(should_fail_with = "reading an unknown nullifier")]
unconstrained fn pay_request_failure_wrong_ephemeral_key() {
    let (s, recipient) = funded();
    let other = open(s, recipient);
    let mut code = open(s, recipient);
    code.eph_x = other.eph_x;
    pay(s, s.user, code, 30);
}

// The payer cannot steer the note to another label or owner: any other commitment is unknown.
#[test(should_fail_with = "reading an unknown nullifier")]
unconstrained fn pay_request_failure_forged_commitment() {
    let (s, recipient) = funded();
    let mut code = open(s, recipient);
    code.commitment += 1;
    pay(s, s.user, code, 30);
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
    s.env.call_public(s.user, LabelledToken::at(s.token).finish_pay_request(code.commitment, code.eph_x, s.user, 30, s.admin));
}

// A request is a birth, so a paused intake refuses it as it refuses a shield.
#[test(should_fail_with = "birth intake unset")]
unconstrained fn open_request_failure_paused_intake() {
    let (s, recipient) = funded();
    set_intake(s, AztecAddress::zero());
    let _ = open(s, recipient);
}

unconstrained fn unshield_public_notes(s: Setup, from: AztecAddress, amount: u128, label: Field) {
    s.env.call_private(from, LabelledToken::at(s.token).unshield_public_notes(amount, label));
}

// Until the registry's root admits the label, the label check refuses before any note is selected.
#[test(should_fail_with = "NotMember")]
unconstrained fn paid_note_failure_transfer_before_admission() {
    let (s, recipient, label) = paid();
    transfer(s, recipient, s.admin, 10, label, solo(label).1);
}

// The paid note is a public note: its way out, admitted or not, is the public balance.
#[test]
unconstrained fn paid_note_unshields_before_admission() {
    let (s, recipient, label) = paid();
    unshield_public_notes(s, recipient, 30, label);
    assert_eq(public_balance(s, recipient), 30);
    assert_eq(public_note_balance(s, recipient), 0);
}

#[test(should_fail_with = "Balance too low")]
unconstrained fn paid_note_failure_ragequit() {
    let (s, recipient, label) = paid();
    ragequit(s, recipient, 30, label);
}

/// As `paid`, with the registry's root admitting the request's label.
unconstrained fn admitted() -> (Setup, AztecAddress, Field, LabelPath) {
    let (s, recipient, label) = paid();
    let (root, path) = solo(label);
    repost(s, 2, root);
    (s, recipient, label, path)
}

// Admission passes the label check, and a protected spend still finds no note: it draws on `private_balances` alone.
#[test(should_fail_with = "Balance too low")]
unconstrained fn paid_note_failure_transfer_once_admitted() {
    let (s, recipient, label, path) = admitted();
    transfer(s, recipient, s.admin, 10, label, path);
}

#[test(should_fail_with = "Balance too low")]
unconstrained fn paid_note_failure_checked_unshield_once_admitted() {
    let (s, recipient, label, path) = admitted();
    unshield(s, recipient, 30, label, path);
}

#[test(should_fail_with = "Balance too low")]
unconstrained fn paid_note_failure_exit_checked_once_admitted() {
    let (s, recipient, label, path) = admitted();
    exit_checked(s, recipient, 30, label, path);
}

// The change of a partial unshield stays a public note under the label, and the parts sum to the payment.
#[test]
unconstrained fn paid_note_unshields_in_parts() {
    let (s, recipient, label) = paid();
    for _ in 0..8 {
        unshield_public_notes(s, recipient, 1, label);
    }
    assert_public_labels(s, recipient, [(label, 22)]);
    unshield_public_notes(s, recipient, 22, label);
    assert_eq(public_balance(s, recipient), 30);
}

#[test(should_fail_with = "Balance too low")]
unconstrained fn paid_note_failure_unshield_past_the_payment() {
    let (s, recipient, label) = paid();
    unshield_public_notes(s, recipient, 8, label);
    unshield_public_notes(s, recipient, 23, label);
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
        DOM_SEP__PP_REQUEST_SECRET,
        DOM_SEP__PP_REQUEST_SEALED_VALIDITY,
        DOM_SEP__PP_REQUEST_EPHEMERAL,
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
