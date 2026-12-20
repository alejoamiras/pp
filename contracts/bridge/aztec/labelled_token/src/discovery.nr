//! The token's message discovery. The handler stores each protected output an `OUTPUT_MSG_TYPE_ID` message names, as a
//! standard note message would, and checks nothing beyond that. Standard and partial note messages go through the
//! contract's own compute functions, which store only a `PublicLabelledNote` in `public_notes`.

use crate::{LabelledToken, note::{LabelledNote, PublicLabelledNote}, outputs::OUTPUT_MSG_TYPE_ID};
use aztec::{
    messages::{
        discovery::private_notes::process_private_note_msg, encoding::MAX_MESSAGE_CONTENT_LEN,
        logs::note::MAX_NOTE_PACKED_LEN, processing::ResolvedTx,
    },
    note::note_interface::{NoteHash, NoteType},
    protocol::{address::AztecAddress, traits::Packable},
    utils::array::subarray,
};

/// The note an output message carries, if it is a `LabelledNote` in `private_balances`: both fields come from the
/// sender, so either alone would let a message place a note elsewhere.
pub(crate) unconstrained fn output_note(
    packed_note: BoundedVec<Field, MAX_NOTE_PACKED_LEN>,
    storage_slot: Field,
    note_type_id: Field,
) -> Option<LabelledNote> {
    if (note_type_id == LabelledNote::get_id())
        & (storage_slot == LabelledToken::storage_layout().private_balances.slot)
        & (packed_note.len() == <LabelledNote as Packable>::N) {
        Option::some(LabelledNote::unpack(subarray(packed_note.storage(), 0)))
    } else {
        Option::none()
    }
}

unconstrained fn output_note_hash(
    packed_note: BoundedVec<Field, MAX_NOTE_PACKED_LEN>,
    owner: AztecAddress,
    storage_slot: Field,
    note_type_id: Field,
    _contract_address: AztecAddress,
    randomness: Field,
) -> Option<Field> {
    output_note(packed_note, storage_slot, note_type_id).map(|note: LabelledNote| {
        note.compute_note_hash(owner, storage_slot, randomness)
    })
}

unconstrained fn output_note_nullifier(
    unique_note_hash: Field,
    packed_note: BoundedVec<Field, MAX_NOTE_PACKED_LEN>,
    owner: AztecAddress,
    storage_slot: Field,
    note_type_id: Field,
    _contract_address: AztecAddress,
    _randomness: Field,
) -> Option<Field> {
    let note = output_note(packed_note, storage_slot, note_type_id);
    if note.is_some() {
        note.unwrap().compute_nullifier_unconstrained(owner, unique_note_hash)
    } else {
        Option::none()
    }
}

/// The note a standard or partial message carries, if it is a `PublicLabelledNote` in `public_notes`: as for an output,
/// the sender picks both fields, so a type-only gate would let a message place a note in `private_balances`.
pub(crate) unconstrained fn public_note(
    packed_note: BoundedVec<Field, MAX_NOTE_PACKED_LEN>,
    storage_slot: Field,
    note_type_id: Field,
) -> Option<PublicLabelledNote> {
    if (note_type_id == PublicLabelledNote::get_id())
        & (storage_slot == LabelledToken::storage_layout().public_notes.slot)
        & (packed_note.len() == <PublicLabelledNote as Packable>::N) {
        Option::some(PublicLabelledNote::unpack(subarray(packed_note.storage(), 0)))
    } else {
        Option::none()
    }
}

pub(crate) unconstrained fn public_note_hash(
    packed_note: BoundedVec<Field, MAX_NOTE_PACKED_LEN>,
    owner: AztecAddress,
    storage_slot: Field,
    note_type_id: Field,
    _contract_address: AztecAddress,
    randomness: Field,
) -> Option<Field> {
    public_note(packed_note, storage_slot, note_type_id).map(|note: PublicLabelledNote| {
        note.compute_note_hash(owner, storage_slot, randomness)
    })
}

pub(crate) unconstrained fn public_note_nullifier(
    unique_note_hash: Field,
    packed_note: BoundedVec<Field, MAX_NOTE_PACKED_LEN>,
    owner: AztecAddress,
    storage_slot: Field,
    note_type_id: Field,
    _contract_address: AztecAddress,
    _randomness: Field,
) -> Option<Field> {
    let note = public_note(packed_note, storage_slot, note_type_id);
    if note.is_some() {
        note.unwrap().compute_nullifier_unconstrained(owner, unique_note_hash)
    } else {
        Option::none()
    }
}

pub unconstrained fn handle_message(
    contract_address: AztecAddress,
    msg_type_id: u64,
    msg_metadata: u64,
    msg_content: BoundedVec<Field, MAX_MESSAGE_CONTENT_LEN>,
    resolved_tx: ResolvedTx,
    _scope: AztecAddress,
) {
    if msg_type_id == OUTPUT_MSG_TYPE_ID {
        process_private_note_msg(
            contract_address,
            resolved_tx.tx_hash,
            resolved_tx.unique_note_hashes_in_tx,
            resolved_tx.first_nullifier_in_tx,
            output_note_hash,
            output_note_nullifier,
            msg_metadata,
            msg_content,
        );
    }
}
