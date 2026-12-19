use crate::{
    LabelledToken,
    test::{
        paths::{BIRTH_PATHS, BIRTH_ROOT, POOL_LABELS, POOL_PATHS, POOL_ROOT},
        utils::{
            assert_labels, balance, DECIMALS, K, L, mint, NAME, post_now, SEED, Setup, setup, store_seed, SYMBOL,
            transfer, values,
        },
    },
};
use asp_registry::label_check::LabelPath;
use aztec::{
    protocol::{address::AztecAddress, traits::FromField},
    test::helpers::txe_oracles::get_last_tx_effects,
};
use bridge_stub::BridgeStub;

global SLOTS: u32 = 8;

/// Slots `0..N` filled from `(amount, label, path)`, the rest unused.
fn slots<let N: u32>(
    fill: [(u128, Field, LabelPath); N],
) -> ([u128; SLOTS], [Field; SLOTS], [LabelPath; SLOTS]) {
    let mut amounts = [0; SLOTS];
    let mut labels = [0; SLOTS];
    let mut paths = [POOL_PATHS[0]; SLOTS];
    for i in 0..N {
        let (a, l, p) = fill[i];
        amounts[i] = a;
        labels[i] = l;
        paths[i] = p;
    }
    (amounts, labels, paths)
}

unconstrained fn pay<let N: u32>(s: Setup, to: AztecAddress, fill: [(u128, Field, LabelPath); N]) {
    let (amounts, labels, paths) = slots(fill);
    s.env.call_private(
        s.user,
        LabelledToken::at(s.token).transfer_private_labels(to, amounts, labels, paths),
    );
}

/// The last transaction's landed nullifiers (after the kernel squashes transient pairs).
unconstrained fn landed_nullifiers() -> u32 {
    get_last_tx_effects().nullifiers.len()
}

/// `N` slots, slot `i` spending `per_slot[i]` ten-unit notes of pool label `i % 5` with 5 change. Slots
/// that share a label each find their own notes: the label holds every slot's notes.
unconstrained fn mint_slots<let N: u32>(s: Setup, per_slot: [u32; N]) -> [(u128, Field, LabelPath); N] {
    let mut fill = [(0, 0, POOL_PATHS[0]); N];
    for i in 0..N {
        for _ in 0..per_slot[i] {
            mint(s, s.user, 10, POOL_LABELS[i % 5]);
        }
        fill[i] = (10 * (per_slot[i] as u128) - 5, POOL_LABELS[i % 5], POOL_PATHS[i % 5]);
    }
    fill
}

#[test]
unconstrained fn labels_pays_each_label_under_its_own_label() {
    let s = setup();
    mint(s, s.user, 50, L);
    mint(s, s.user, 40, K);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    pay(s, s.admin, [(20, L, POOL_PATHS[0]), (40, K, POOL_PATHS[1])]);
    assert_labels(s, s.user, [(L, 30)]);
    assert_labels(s, s.admin, [(L, 20), (K, 40)]);
}

#[test]
unconstrained fn labels_known_recipient_one_two_four() {
    let s = setup();
    for i in 0..5 {
        mint(s, s.user, 50, POOL_LABELS[i]);
    }
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    // Lands the user's handshake with the admin.
    transfer(s, s.user, s.admin, 1, POOL_LABELS[4], POOL_PATHS[4]);
    pay(s, s.admin, [(20, POOL_LABELS[0], POOL_PATHS[0])]);
    pay(s, s.admin, [(20, POOL_LABELS[0], POOL_PATHS[0]), (20, POOL_LABELS[1], POOL_PATHS[1])]);
    pay(
        s,
        s.admin,
        [
            (10, POOL_LABELS[0], POOL_PATHS[0]),
            (20, POOL_LABELS[1], POOL_PATHS[1]),
            (30, POOL_LABELS[2], POOL_PATHS[2]),
            (40, POOL_LABELS[3], POOL_PATHS[3]),
        ],
    );
    assert_eq(balance(s, s.user), 250 - 161);
    assert_eq(balance(s, s.admin), 161);
}

#[test]
unconstrained fn labels_first_contact_four_labels() {
    let s = setup();
    for i in 0..4 {
        mint(s, s.user, 50, POOL_LABELS[i]);
    }
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    pay(
        s,
        s.admin,
        [
            (10, POOL_LABELS[0], POOL_PATHS[0]),
            (20, POOL_LABELS[1], POOL_PATHS[1]),
            (30, POOL_LABELS[2], POOL_PATHS[2]),
            (40, POOL_LABELS[3], POOL_PATHS[3]),
        ],
    );
    assert_labels(
        s,
        s.admin,
        [(POOL_LABELS[0], 10), (POOL_LABELS[1], 20), (POOL_LABELS[2], 30), (POOL_LABELS[3], 40)],
    );
}

/// `N` slots of 8 notes each with change, to a warm recipient.
unconstrained fn eight_note_slots_warm<let N: u32>() {
    let s = setup();
    let fill = mint_slots(s, [8; N]);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    // Warms the user's pair with the admin.
    mint(s, s.user, 10, POOL_LABELS[4]);
    transfer(s, s.user, s.admin, 1, POOL_LABELS[4], POOL_PATHS[4]);
    pay(s, s.admin, fill);
}

#[test]
unconstrained fn labels_six_slots_of_eight_notes_warm() {
    eight_note_slots_warm::<6>();
    // 1 + 6 × (8 notes + recipient); change spends no nullifier.
    assert_eq(landed_nullifiers(), 55);
}

#[test]
unconstrained fn labels_seven_slots_of_eight_notes_warm() {
    eight_note_slots_warm::<7>();
    // 1 + 7 × 9: exactly the transaction's 64.
    assert_eq(landed_nullifiers(), 64);
}

// 1 + 8 × 9 = 73, past the transaction's 64.
#[test(should_fail_with = "Array size exceeds target length")]
unconstrained fn labels_eight_slots_of_eight_notes_warm() {
    eight_note_slots_warm::<8>();
}

#[test]
unconstrained fn labels_eight_slots_of_one_note() {
    let s = setup();
    for i in 0..5 {
        mint(s, s.user, 100, POOL_LABELS[i]);
    }
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    transfer(s, s.user, s.admin, 1, POOL_LABELS[0], POOL_PATHS[0]);
    let mut fill = [(0, 0, POOL_PATHS[0]); 8];
    for i in 0..8 {
        fill[i] = (5, POOL_LABELS[i % 5], POOL_PATHS[i % 5]);
    }
    pay(s, s.admin, fill);
    // 1 + 8 × (1 note + recipient) = 17 before squashing, the recipient warm. Slots 5 to 7 share labels
    // 0 to 2 and spend the change slots 0 to 2 just made, so those 3 notes squash with their nullifiers.
    assert_eq(landed_nullifiers(), 14);
}

#[test(should_fail_with = "NotMember")]
unconstrained fn labels_failure_one_slot_not_member() {
    let s = setup();
    mint(s, s.user, 50, L);
    mint(s, s.user, 40, K);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    pay(s, s.admin, [(20, L, POOL_PATHS[0]), (40, K, BIRTH_PATHS[1])]);
}

#[test(should_fail_with = "Balance too low")]
unconstrained fn labels_failure_one_slot_short() {
    let s = setup();
    mint(s, s.user, 50, L);
    mint(s, s.user, 40, K);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    pay(s, s.admin, [(20, L, POOL_PATHS[0]), (41, K, POOL_PATHS[1])]);
}

#[test(should_fail_with = "zero recipient")]
unconstrained fn labels_failure_zero_recipient() {
    let s = setup();
    mint(s, s.user, 50, L);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    pay(s, AztecAddress::zero(), [(20, L, POOL_PATHS[0])]);
}

// x = 3 is off the curve: 3^3 - 17 is a non-residue.
#[test(should_fail_with = "invalid recipient")]
unconstrained fn labels_failure_invalid_recipient() {
    let s = setup();
    mint(s, s.user, 50, L);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    pay(s, AztecAddress::from_field(3), [(20, L, POOL_PATHS[0])]);
}

// The self pair cold: each slot's payment to the user opens its own handshake, and payment and change stay in the label.
#[test]
unconstrained fn labels_to_self_keeps_each_label() {
    let s = setup();
    mint(s, s.user, 50, L);
    mint(s, s.user, 40, K);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    pay(s, s.user, [(20, L, POOL_PATHS[0]), (30, K, POOL_PATHS[1])]);
    assert_labels(s, s.user, [(L, 50), (K, 40)]);
    // The minted notes are spent: each label now holds its change and its payment.
    assert_eq(values(s, s.user, L, 0), BoundedVec::from_array([30, 20]));
    assert_eq(values(s, s.user, K, 0), BoundedVec::from_array([30, 10]));
}

#[test(should_fail_with = "zero amount")]
unconstrained fn labels_failure_no_slot() {
    let s = setup();
    mint(s, s.user, 50, L);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    let none: [(u128, Field, LabelPath); 0] = [];
    pay(s, s.admin, none);
}

#[test(should_fail_with = "can only be called by the same contract")]
unconstrained fn pay_label_failure_external_caller() {
    let s = setup();
    mint(s, s.admin, 50, L);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    // The user names the admin as owner: only the token may.
    s.env.call_private(
        s.user,
        LabelledToken::at(s.token).pay_label(s.admin, s.user, 20, L, POOL_PATHS[0]),
    );
}

// 1 + 7 × 9 + 7 handshakes = 71 before squashing, past 64 although six of the seven would squash and
// the same shape to a warm recipient fits.
#[test(should_fail_with = "Array size exceeds target length")]
unconstrained fn seven_by_eight_first_contact() {
    let s = setup();
    let fill = mint_slots(s, [8; 7]);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    pay(s, s.poster, fill);
}

// The heaviest shape the app's rule admits: 8 parts, 3 of 6 notes and 5 of 5, every part with change,
// the recipient cold. 1 + 3 × 7 + 5 × 6 + 8 handshakes = 60 before squashing on an initialized account;
// the 7 later handshakes squash, so 53 land.
#[test]
unconstrained fn labels_heaviest_admitted_recipient_cold() {
    let s = setup();
    let fill = mint_slots(s, [6, 6, 6, 5, 5, 5, 5, 5]);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    pay(s, s.admin, fill);
    assert_eq(landed_nullifiers(), 53);
}

// 5 × 8 with change, the recipient cold: 1 + 5 × 9 + 5 = 51 before squashing; 47 land.
#[test]
unconstrained fn labels_five_by_eight_recipient_cold() {
    let s = setup();
    let fill = mint_slots(s, [8; 5]);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    pay(s, s.admin, fill);
    assert_eq(landed_nullifiers(), 47);
}

// 6 × 8 with change to a recipient whose handshake with the user another app opened: the token's first
// delivery validates it at index 0 (+1 once for the pair, not per part). 1 + 6 × 9 + 1 = 56.
#[test]
unconstrained fn six_by_eight_index_zero_pair() {
    let mut s = setup();
    let fill = mint_slots(s, [8; 6]);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    let other = s.env.deploy("LabelledToken").with_public_initializer(
        s.admin,
        LabelledToken::interface().constructor(NAME, SYMBOL, DECIMALS, s.stub, s.registry),
    );
    store_seed(s.env, other, SEED);
    s.env.call_private(s.user, BridgeStub::at(s.stub).mint(other, s.user, 10, L));
    s.env.call_private(
        s.user,
        LabelledToken::at(other).transfer_private(s.poster, 10, L, POOL_PATHS[0]),
    );
    pay(s, s.poster, fill);
    assert_eq(landed_nullifiers(), 56);
}

#[test]
unconstrained fn labels_unused_slot_is_not_checked() {
    let s = setup();
    mint(s, s.user, 50, L);
    mint(s, s.user, 40, POOL_LABELS[2]);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    // Slot 1 is unused: its label and its path, which would fail the check, are never read.
    let (mut amounts, mut labels, mut paths) = slots([(20, L, POOL_PATHS[0])]);
    labels[1] = K;
    paths[1] = BIRTH_PATHS[1];
    amounts[2] = 40;
    labels[2] = POOL_LABELS[2];
    paths[2] = POOL_PATHS[2];
    s.env.call_private(
        s.user,
        LabelledToken::at(s.token).transfer_private_labels(s.admin, amounts, labels, paths),
    );
    assert_labels(s, s.user, [(L, 30)]);
    assert_labels(s, s.admin, [(L, 20), (POOL_LABELS[2], 40)]);
}

/// The send that publishes the most private logs: every slot used, each with change, to a recipient that is a first
/// contact. `apps/web`'s `chunks.ts` budgets a transaction's logs from these counts: a log per note written, and
/// a first contact adds one per delivery and one more.
#[test]
unconstrained fn labels_eight_slots_first_contact_logs() {
    let mut s = setup();
    let fill = mint_slots(s, [1; 8]);
    post_now(s, POOL_ROOT, BIRTH_ROOT);
    let to = s.env.create_light_account();
    pay(s, to, fill);
    assert_eq(get_last_tx_effects().private_logs.len(), 8 + 8 + 9);
    let fill = mint_slots(s, [1; 8]);
    pay(s, to, fill);
    assert_eq(get_last_tx_effects().private_logs.len(), 8 + 8);
}
