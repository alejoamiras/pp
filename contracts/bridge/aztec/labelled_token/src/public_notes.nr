//! One owner's `PublicLabelledNote`s: shield births and paid requests. Their only way out is back to the owner's public
//! balance; no function moves their value into `private_balances`, and no protected spend selects them.

use crate::{balance_set::{LABELS_PER_PAGE, MAX_NOTES, VALUES_PER_PAGE}, note::{PublicLabelledNote, self_delivery}};
use aztec::{
    context::{PrivateContext, UtilityContext},
    messages::delivery::MessageDeliveryBuilder,
    note::{
        HintedNote,
        note_getter_options::{NoteGetterOptions, SortOrder},
        note_interface::NoteProperties,
        note_viewer_options::NoteViewerOptions,
    },
    protocol::{address::AztecAddress, constants::MAX_NOTE_HASH_READ_REQUESTS_PER_CALL},
    state_vars::{OwnedStateVariable, PrivateSet},
    utils::comparison::Comparator,
};

pub struct PublicNoteSet<Context> {
    set: PrivateSet<PublicLabelledNote, Context>,
    owner: AztecAddress,
}

impl<Context> OwnedStateVariable<Context> for PublicNoteSet<Context> {
    fn new(context: Context, storage_slot: Field, owner: AztecAddress) -> Self {
        Self { set: PrivateSet::new(context, storage_slot, owner), owner }
    }
}

impl PublicNoteSet<&mut PrivateContext> {
    /// Credits `amount` under `label` with `create_note`'s randomness and the standard note message: no S1 covers it.
    /// `amount` is never zero.
    pub fn add<D>(self, label: Field, amount: u128, delivery: D)
    where
        D: MessageDeliveryBuilder,
    {
        self.set.insert(PublicLabelledNote { label, value: amount }).deliver(delivery);
    }

    /// Spends `amount` of `label`; the change returns to the owner under the same label, here. Fails with "Balance too
    /// low" unless at most `MAX_NOTES` notes cover it.
    pub fn sub(self, label: Field, amount: u128) {
        let options = NoteGetterOptions::with_preprocessor(preprocess_min_sum, amount)
            .select(PublicLabelledNote::properties().label, Comparator.EQ, label)
            .sort(PublicLabelledNote::properties().value, SortOrder.DESC)
            .set_limit(MAX_NOTES);
        let notes = self.set.pop_notes(options);
        let mut taken = 0 as u128;
        for i in 0..options.limit {
            if i < notes.len() {
                taken += notes.get_unchecked(i).value;
            }
        }
        assert(taken >= amount, "Balance too low");
        if taken != amount {
            self.add(label, taken - amount, self_delivery(self.owner));
        }
    }
}

impl PublicNoteSet<UtilityContext> {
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
    pub unconstrained fn labels(self, start: u32) -> BoundedVec<(Field, u128), LABELS_PER_PAGE> {
        let mut seen: [(Field, u128)] = @[];
        let mut offset = 0;
        let mut more = true;
        while more {
            let notes = self.set.view_notes(NoteViewerOptions::new().set_offset(offset));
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
            offset += notes.len();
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

    /// The values of `label`'s notes, largest first, from the `start`-th.
    pub unconstrained fn values_of(self, label: Field, start: u32) -> BoundedVec<u128, VALUES_PER_PAGE> {
        let options = NoteViewerOptions::new()
            .select(PublicLabelledNote::properties().label, Comparator.EQ, label)
            .sort(PublicLabelledNote::properties().value, SortOrder.DESC)
            .set_offset(start);
        let notes = self.set.view_notes(options);
        let mut values = BoundedVec::new();
        for i in 0..notes.len() {
            values.push(notes.get(i).value);
        }
        values
    }
}

/// As `balance_set::preprocess_min_sum`: unconstrained, so a prover that bypasses it only picks which of its own notes
/// of the label to spend, and `sub` still checks the total.
fn preprocess_min_sum(
    notes: [Option<HintedNote<PublicLabelledNote>>; MAX_NOTE_HASH_READ_REQUESTS_PER_CALL],
    min_sum: u128,
) -> [Option<HintedNote<PublicLabelledNote>>; MAX_NOTE_HASH_READ_REQUESTS_PER_CALL] {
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
