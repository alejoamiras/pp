//! The first hash round of every labelled note. `@pp/bridge-spec/note-commitment` and the policy recompute it, so
//! a drift moves every note hash.

use aztec::note::partial_note::DOM_SEP__PARTIAL_NOTE_COMMITMENT;
use aztec::protocol::address::AztecAddress;
use aztec::protocol::hash::poseidon2_hash_with_separator;
use aztec::protocol::traits::ToField;

/// Commits to the owner and the label under the note's randomness; the note's hash adds the slot and the value.
/// The separator is aztec-nr's partial-note one, kept so that every note already written keeps its hash.
pub fn note_commitment(owner: AztecAddress, label: Field, randomness: Field) -> Field {
    poseidon2_hash_with_separator([owner.to_field(), label, randomness], DOM_SEP__PARTIAL_NOTE_COMMITMENT)
}
