// Adapted from aztec-standards v6.0.0 (`balance_set`, `MultiBalanceSet`).
// Copyright (c) 2024-2026 Aztec Foundation. MIT License; see THIRD_PARTY_LICENSE.
use crate::note::LabelledNote;
use aztec::{
    context::{NoteExistenceRequest, PrivateContext, UtilityContext},
    keys::getters::get_public_keys,
    messages::delivery::{MessageDelivery, OnchainConstrainedDelivery},
    note::{
        ConfirmedNote,
        HintedNote,
        note_getter_options::{NoteStatus, SortOrder},
        note_interface::{NoteHash, NoteProperties},
        note_viewer_options::NoteViewerOptions,
        utils::{compute_confirmed_note_hash_for_nullification, compute_note_nullifier},
    },
    oracle::notes::get_notes,
    protocol::{
        address::AztecAddress,
        constants::{MAX_NOTE_HASH_READ_REQUESTS_PER_CALL, MAX_PRIVATE_CALL_STACK_LENGTH_PER_CALL},
        hash::{compute_siloed_note_hash, compute_unique_note_hash},
    },
    state_vars::{OwnedStateVariable, PrivateSet},
    utils::comparison::Comparator,
};

/// Notes one call may spend. A larger amount takes several calls.
pub global MAX_NOTES: u32 = 8;
/// Slots of `transfer_private_labels`: each used slot is one nested call.
pub global MAX_LABELS: u32 = MAX_PRIVATE_CALL_STACK_LENGTH_PER_CALL;
/// Distinct labels one `labels` page returns.
pub global LABELS_PER_PAGE: u32 = 16;
/// Note values one `values_of` page returns: one note-viewer page.
pub global VALUES_PER_PAGE: u32 = 10;

/// Every balance note is delivered this way. Constrained, so a dishonest sender cannot commit a note
/// whose log its owner cannot find. A non-interactive handshake, so the wallet cannot pick an
/// interactive one, which publishes nothing on chain and fails while the recipient is offline. An
/// existing handshake for the pair, of either kind, is still reused.
pub fn delivery() -> OnchainConstrainedDelivery {
    let mut mode = MessageDelivery::onchain_constrained();
    mode.via_non_interactive_handshake()
}

/// One owner's labelled notes. Spends are scoped to one label, which `try_sub` re-checks in the
/// circuit for every note it spends.
pub struct LabelledBalanceSet<Context> {
    set: PrivateSet<LabelledNote, Context>,
    context: Context,
    storage_slot: Field,
    owner: AztecAddress,
}

impl<Context> OwnedStateVariable<Context> for LabelledBalanceSet<Context> {
    fn new(context: Context, storage_slot: Field, owner: AztecAddress) -> Self {
        Self { set: PrivateSet::new(context, storage_slot, owner), context, storage_slot, owner }
    }
}

impl LabelledBalanceSet<&mut PrivateContext> {
    /// Credits `amount` under `label`. A zero amount writes no note.
    pub fn add(self, label: Field, amount: u128) {
        if amount != 0 {
            self.set.insert(LabelledNote { label, value: amount }).deliver(delivery());
        }
    }

    /// Nullifies up to `MAX_NOTES` notes of `label`, largest first, stopping once `amount` is covered.
    /// The PXE picks the notes; the circuit enforces their label and descending value, not that they
    /// are the owner's largest. Returns their total, which may fall short of `amount`; the caller
    /// decides.
    ///
    /// `PrivateSet::pop_notes` with its select, sort and limit, with three costs removed: the label and
    /// the order are compared as values rather than through a byte decomposition per note, and the
    /// nullifier secret is requested once instead of once per note. Every check it makes is kept.
    pub fn try_sub(self, label: Field, amount: u128) -> u128 {
        // Safety: each returned note is checked below to be this contract's, this set's and this owner's,
        // under `label`, in descending order, and to exist; the prover only chooses among its own notes.
        let hinted = unsafe { fetch(self.storage_slot, self.owner, label, amount) };
        assert(hinted.len() <= MAX_NOTES, "Got more notes than limit.");
        let this = self.context.this_address();
        let mut confirmed: [ConfirmedNote<LabelledNote>; MAX_NOTES] = std::mem::zeroed();
        let mut previous = 0 as u128;
        let mut total = 0 as u128;
        for i in 0..MAX_NOTES {
            if i < hinted.len() {
                let note = hinted.get_unchecked(i);
                assert(note.contract_address.eq(this), "Note contract address mismatch.");
                assert(note.owner.eq(self.owner), "Note owner mismatch.");
                assert(note.storage_slot == self.storage_slot, "Note storage slot mismatch.");
                assert(note.note.label == label, "Mismatch return note field.");
                if i != 0 {
                    assert(note.note.value <= previous, "Return notes not sorted in descending order.");
                }
                previous = note.note.value;
                // As `compute_note_existence_request`, keeping the hash it proves.
                let note_hash = note.note.compute_note_hash(note.owner, note.storage_slot, note.randomness);
                let proven = if note.metadata.is_settled() {
                    compute_unique_note_hash(
                        note.metadata.to_settled().note_nonce(),
                        compute_siloed_note_hash(note.contract_address, note_hash),
                    )
                } else {
                    note_hash
                };
                let request = if note.metadata.is_settled() {
                    NoteExistenceRequest::for_settled(proven)
                } else {
                    NoteExistenceRequest::for_pending(note_hash, note.contract_address)
                };
                self.context.assert_note_exists(request);
                confirmed[i] = ConfirmedNote {
                    note: note.note,
                    contract_address: note.contract_address,
                    owner: note.owner,
                    randomness: note.randomness,
                    storage_slot: note.storage_slot,
                    metadata: note.metadata,
                    proven_note_hash: proven,
                };
                total += note.note.value;
            }
        }
        // The secret `LabelledNote::compute_nullifier` requests for every note of this owner.
        let secret = self.context.request_nhk_app(get_public_keys(self.owner).npk_m_hash);
        for i in 0..MAX_NOTES {
            if i < hinted.len() {
                let note = confirmed[i];
                let for_nullification = compute_confirmed_note_hash_for_nullification(note);
                let nullifier = compute_note_nullifier(for_nullification, [secret]);
                // As `destroy_note`: a settled note is nullified by value alone, a pending one names its hash.
                let note_hash = if note.metadata.is_settled() { 0 } else { for_nullification };
                self.context.push_nullifier_for_note_hash(nullifier, note_hash);
            }
        }
        total
    }
}

/// The notes `pop_notes` would read: `label`'s active notes, largest first, at most `MAX_NOTES`, cut by
/// `preprocess_min_sum` at `amount`.
unconstrained fn fetch(
    storage_slot: Field,
    owner: AztecAddress,
    label: Field,
    amount: u128,
) -> BoundedVec<HintedNote<LabelledNote>, MAX_NOTES> {
    let by_label = LabelledNote::properties().label;
    let by_value = LabelledNote::properties().value;
    let found: [Option<HintedNote<LabelledNote>>; MAX_NOTE_HASH_READ_REQUESTS_PER_CALL] = get_notes(
        Option::some(owner),
        storage_slot,
        1,
        [by_label.index, 0],
        [by_label.offset, 0],
        [by_label.length, 0],
        [label, 0],
        [Comparator.EQ, 0],
        [by_value.index, 0],
        [by_value.offset, 0],
        [by_value.length, 0],
        [SortOrder.DESC, 0],
        MAX_NOTES,
        0,
        NoteStatus.ACTIVE,
    );
    let kept = preprocess_min_sum(found, amount);
    let mut notes = BoundedVec::new();
    for i in 0..MAX_NOTES {
        if kept[i].is_some() {
            notes.push(kept[i].unwrap_unchecked());
        }
    }
    notes
}

impl LabelledBalanceSet<UtilityContext> {
    pub unconstrained fn balance_of(self) -> u128 {
        let mut total = 0 as u128;
        let mut offset = 0;
        let mut more = true;
        while more {
            let notes = self.set.view_notes(NoteViewerOptions::new().set_offset(offset));
            for i in 0..notes.len() {
                total += notes.get(i).value;
            }
            offset += notes.len();
            more = notes.len() == notes.max_len();
        }
        total
    }

    /// `(label, balance)` per distinct label, in first-seen order, from the `start`-th label.
    /// Reads every note page, so its work grows with the owner's notes and labels.
    pub unconstrained fn labels(self, start: u32) -> BoundedVec<(Field, u128), LABELS_PER_PAGE> {
        // A vector, not a BoundedVec: every shield mints a new label, so no cap on an owner's labels holds.
        let mut seen: [(Field, u128)] = @[];
        let mut note_offset = 0;
        let mut more = true;
        while more {
            let notes = self.set.view_notes(NoteViewerOptions::new().set_offset(note_offset));
            for i in 0..notes.len() {
                let note = notes.get(i);
                let mut found = false;
                for j in 0..seen.len() {
                    let (label, sum) = seen[j];
                    if !found & (label == note.label) {
                        seen[j] = (label, sum + note.value);
                        found = true;
                    }
                }
                if !found {
                    seen = seen.push_back((note.label, note.value));
                }
            }
            note_offset += notes.len();
            more = notes.len() == notes.max_len();
        }
        let mut page = BoundedVec::new();
        for j in start..seen.len() {
            if page.len() < LABELS_PER_PAGE {
                page.push(seen[j]);
            }
        }
        page
    }

    /// The values of `label`'s notes, largest first, from the `start`-th: the amounts a caller needs
    /// to spend exact chunks of at most `MAX_NOTES` notes.
    pub unconstrained fn values_of(
        self,
        label: Field,
        start: u32,
    ) -> BoundedVec<u128, VALUES_PER_PAGE> {
        let options = NoteViewerOptions::new()
            .select(LabelledNote::properties().label, Comparator.EQ, label)
            .sort(LabelledNote::properties().value, SortOrder.DESC)
            .set_offset(start);
        let notes = self.set.view_notes(options);
        let mut values = BoundedVec::new();
        for i in 0..notes.len() {
            values.push(notes.get(i).value);
        }
        values
    }
}

/// Keeps notes, in retrieved (value-descending) order, until their sum reaches `min_sum`. It runs
/// unconstrained: a prover that bypasses it only chooses which of its own notes of the label to
/// spend, and the caller still checks the total.
pub fn preprocess_min_sum(
    notes: [Option<HintedNote<LabelledNote>>; MAX_NOTE_HASH_READ_REQUESTS_PER_CALL],
    min_sum: u128,
) -> [Option<HintedNote<LabelledNote>>; MAX_NOTE_HASH_READ_REQUESTS_PER_CALL] {
    let mut selected = [Option::none(); MAX_NOTE_HASH_READ_REQUESTS_PER_CALL];
    let mut sum = 0 as u128;
    for i in 0..notes.len() {
        if notes[i].is_some() & (sum < min_sum) {
            let hinted = notes[i].unwrap_unchecked();
            selected[i] = Option::some(hinted);
            sum += hinted.note.value;
        }
    }
    selected
}
