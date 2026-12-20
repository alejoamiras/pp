// Adapted from aztec-standards v6.0.0 (`balance_set`, `MultiBalanceSet`).
// Copyright (c) 2024-2026 Aztec Foundation. MIT License; see THIRD_PARTY_LICENSE.
use crate::{note::{LabelledNote, self_delivery}, outputs::insert_output};
use aztec::{
    context::{PrivateContext, UtilityContext},
    messages::delivery::{MessageDelivery, OnchainConstrainedDelivery},
    note::{
        HintedNote,
        note_getter_options::{NoteGetterOptions, SortOrder},
        note_interface::NoteProperties,
        note_viewer_options::NoteViewerOptions,
    },
    protocol::{
        address::AztecAddress,
        constants::{
            MAX_NOTE_HASH_READ_REQUESTS_PER_CALL, MAX_NULLIFIERS_PER_CALL, MAX_PRIVATE_CALL_STACK_LENGTH_PER_CALL,
        },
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

/// Every note to a recipient is delivered this way; change and the bridge mint go through `add_own`. Constrained, so a
/// dishonest sender cannot commit a note whose log its recipient cannot find. A non-interactive handshake, so the wallet cannot pick an
/// interactive one, which publishes nothing on chain and fails while the recipient is offline. An
/// existing handshake for the pair, of either kind, is still reused.
pub fn delivery() -> OnchainConstrainedDelivery {
    let mut mode = MessageDelivery::onchain_constrained();
    mode.via_non_interactive_handshake()
}

/// One owner's labelled notes. Spends are scoped to one label by a select that the note getter
/// re-checks in the circuit.
pub struct LabelledBalanceSet<Context> {
    set: PrivateSet<LabelledNote, Context>,
    owner: AztecAddress,
}

impl<Context> OwnedStateVariable<Context> for LabelledBalanceSet<Context> {
    fn new(context: Context, storage_slot: Field, owner: AztecAddress) -> Self {
        Self { set: PrivateSet::new(context, storage_slot, owner), owner }
    }
}

impl LabelledBalanceSet<&mut PrivateContext> {
    /// Credits `amount` under `label` as a protected output (`insert_output`). A zero amount writes no note.
    pub fn add(self, label: Field, amount: u128) {
        if amount != 0 {
            let note = LabelledNote { label, value: amount };
            insert_output(self.set.context, self.owner, self.set.storage_slot, note, delivery());
        }
    }

    /// Credits `amount` under `label` to the set's owner as a protected output, delivered by the owner's own prover:
    /// a spend's change, or a mint whose minter mints only to its caller. A zero amount writes no note.
    pub fn add_own(self, label: Field, amount: u128) {
        if amount != 0 {
            // Constrained self-delivery would open the owner's own pair, whose announcement is tagged from
            // its address alone. The price: the log is not proved, only a prover holding the owner's keys can
            // write it, and it shares the owner's one tag sequence with request openings, so two of them
            // proven from the same state carry the same tag.
            let note = LabelledNote { label, value: amount };
            insert_output(self.set.context, self.owner, self.set.storage_slot, note, self_delivery(self.owner));
        }
    }

    /// Credits a shield's birth note: no S1 covers a shield, so it takes `create_note`'s randomness and the standard
    /// note message. `amount` is never zero.
    pub fn add_birth(self, label: Field, amount: u128) {
        self.set.insert(LabelledNote { label, value: amount }).deliver(delivery());
    }

    /// Spends `amount` of `label`: with `sub_pair`, the set's only debit, so a spend's change always
    /// returns to its owner under the same label. Fails with "Balance too low" unless at most `MAX_NOTES`
    /// notes cover it.
    pub fn sub(self, label: Field, amount: u128) {
        let (taken, _) = self.try_sub(label, amount);
        assert(taken >= amount, "Balance too low");
        self.add_own(label, taken - amount);
    }

    /// `sub` for two parts, both covered before either change is written, so a pair checks everything
    /// before its first write. The second part therefore cannot spend the first's change, even under the
    /// same label. `spare` is the nullifiers the caller pushes after this in the same call: the notes'
    /// nullifiers and those must fit the call's limit, which would otherwise fail a later push after a
    /// delivery. Fails with "too many notes" when they do not.
    pub fn sub_pair(self, labels: [Field; 2], amounts: [u128; 2], spare: u32) {
        let (taken0, notes0) = self.try_sub(labels[0], amounts[0]);
        let (taken1, notes1) = self.try_sub(labels[1], amounts[1]);
        assert(taken0 >= amounts[0], "Balance too low");
        assert(taken1 >= amounts[1], "Balance too low");
        assert(notes0 + notes1 + spare <= MAX_NULLIFIERS_PER_CALL, "too many notes");
        self.add_own(labels[0], taken0 - amounts[0]);
        self.add_own(labels[1], taken1 - amounts[1]);
    }

    /// Nullifies up to `MAX_NOTES` notes of `label`, largest first, stopping once `amount` is covered.
    /// The PXE picks the notes; the circuit enforces their label and descending value, not that they
    /// are the owner's largest. Returns their total, which may fall short of `amount`, and their count.
    fn try_sub(self, label: Field, amount: u128) -> (u128, u32) {
        let options = NoteGetterOptions::with_preprocessor(preprocess_min_sum, amount)
            .select(LabelledNote::properties().label, Comparator.EQ, label)
            .sort(LabelledNote::properties().value, SortOrder.DESC)
            .set_limit(MAX_NOTES);
        let notes = self.set.pop_notes(options);
        let mut total = 0 as u128;
        for i in 0..options.limit {
            if i < notes.len() {
                total += notes.get_unchecked(i).value;
            }
        }
        (total, notes.len())
    }
}

impl LabelledBalanceSet<UtilityContext> {
    pub unconstrained fn balance_of(self) -> u128 {
        self.fold_notes(0 as u128, |total: u128, note: LabelledNote| total + note.value)
    }

    /// `(label, balance)` per distinct label, in first-seen order, from the `start`-th label.
    /// Reads every note page, so its work grows with the owner's notes and labels.
    pub unconstrained fn labels(self, start: u32) -> BoundedVec<(Field, u128), LABELS_PER_PAGE> {
        // A vector, not a BoundedVec: every shield mints a new label, so no cap on an owner's labels holds.
        let seen = self.fold_notes(
            @[],
            |seen: [(Field, u128)], note: LabelledNote| {
                let mut seen = seen;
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
                seen
            },
        );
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

    /// Folds `f` over every note of the set, one note-viewer page at a time, holding only the
    /// accumulator between pages.
    unconstrained fn fold_notes<T, Env>(self, init: T, f: fn[Env](T, LabelledNote) -> T) -> T {
        let mut acc = init;
        let mut offset = 0;
        let mut more = true;
        while more {
            let notes = self.set.view_notes(NoteViewerOptions::new().set_offset(offset));
            for i in 0..notes.len() {
                acc = f(acc, notes.get(i));
            }
            offset += notes.len();
            more = notes.len() == notes.max_len();
        }
        acc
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
