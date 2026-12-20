//! The token's message discovery. Without a discovery pin, the handler stores each protected output an
//! `OUTPUT_MSG_TYPE_ID` message names, as a standard note message would. With one, it stores an output only if the S1
//! its transaction publishes passes every `output_refusal` check against the pin, and drops it otherwise. Standard and
//! partial note messages go through the contract's own compute functions, which store only a `PublicLabelledNote` in
//! `public_notes`.

use crate::{LabelledToken, note::{LabelledNote, PublicLabelledNote}, outputs::OUTPUT_MSG_TYPE_ID};
use aztec::{
    messages::{
        discovery::private_notes::process_private_note_msg, encoding::MAX_MESSAGE_CONTENT_LEN,
        logs::note::MAX_NOTE_PACKED_LEN, processing::ResolvedTx,
    },
    note::note_interface::{NoteHash, NoteType},
    oracle::{
        execution::get_utility_context, get_l1_to_l2_membership_witness::try_get_l1_to_l2_membership_witness,
        message_processing::get_tx_effect,
    },
    protocol::{
        address::AztecAddress,
        hash::{compute_siloed_note_hash, compute_siloed_private_log_first_field},
        traits::{FromField, Packable, ToField},
    },
    utils::array::{subarray, subbvec},
};
use crate::discovery_pin::{load_discovery_pin, note_unpinned_discovery};
use aztec::protocol::logging::warn_log_format;
use pp_hash::{
    validity::{
        DiscoveryPin, OUTPUT_TAKEN, output_refusal, REFUSED_DA, REFUSED_EXITS, REFUSED_LINK, REFUSED_LISTING,
        REFUSED_NULLIFIERS, REFUSED_REGISTRATION,
    },
    validity_da::VALIDITY_DA_TAG_V1,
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

/// The siloed note hash of the protected output an `OUTPUT_MSG_TYPE_ID` message carries, if it carries one. The
/// content is a private note message's, `[owner, storage_slot, randomness, ...packed_note]`, read as
/// `process_private_note_msg` reads it, so the note checked is the note stored.
unconstrained fn output_siloed_note_hash(
    token: AztecAddress,
    msg_metadata: u64,
    msg_content: BoundedVec<Field, MAX_MESSAGE_CONTENT_LEN>,
) -> Option<Field> {
    if msg_content.len() < 3 {
        Option::none()
    } else {
        let owner = AztecAddress::from_field(msg_content.get(0));
        let storage_slot = msg_content.get(1);
        let randomness = msg_content.get(2);
        output_note(subbvec(msg_content, 3), storage_slot, msg_metadata as Field).map(|note: LabelledNote| {
            compute_siloed_note_hash(token, note.compute_note_hash(owner, storage_slot, randomness))
        })
    }
}

/// `output_refusal` of the output with siloed note hash `siloed_note_hash` in transaction `tx_hash`, against this
/// PXE's synced header and L1→L2 tree. A transaction whose effect the node does not return has no readable S1.
unconstrained fn output_verdict(
    token: AztecAddress,
    pin: DiscoveryPin,
    tx_hash: Field,
    siloed_note_hash: Field,
) -> u8 {
    let effect = get_tx_effect(tx_hash);
    if effect.is_none() {
        REFUSED_DA
    } else {
        let header = get_utility_context().block_header();
        output_refusal(
            pin,
            siloed_note_hash,
            effect.unwrap_unchecked(),
            compute_siloed_private_log_first_field(token, VALIDITY_DA_TAG_V1),
            header.chain_id(),
            header.version(),
            header.state.l1_to_l2_message_tree.root,
            |leaf| try_get_l1_to_l2_membership_witness(leaf, Option::none()),
        )
    }
}

/// Logs why the output `siloed_note_hash` of transaction `tx_hash` was dropped.
unconstrained fn warn_dropped(verdict: u8, tx_hash: Field, siloed_note_hash: Field) {
    let at = [tx_hash, siloed_note_hash];
    if verdict == REFUSED_DA {
        warn_log_format("pp discovery: DA, no readable S1 in tx {0}; output {1} dropped", at);
    } else if verdict == REFUSED_LINK {
        warn_log_format("pp discovery: LINK, the S1 of tx {0} is another link's; output {1} dropped", at);
    } else if verdict == REFUSED_LISTING {
        warn_log_format("pp discovery: LISTING, the S1 of tx {0} does not list output {1} once", at);
    } else if verdict == REFUSED_NULLIFIERS {
        warn_log_format("pp discovery: NULLIFIERS, tx {0} lacks a nullifier its S1 requires; output {1} dropped", at);
    } else if verdict == REFUSED_EXITS {
        warn_log_format("pp discovery: EXITS, tx {0} lacks an exit its S1 names; output {1} dropped", at);
    } else if verdict == REFUSED_REGISTRATION {
        warn_log_format("pp discovery: REGISTRATION, the S1 key of tx {0} is not registered; output {1} dropped", at);
    } else {
        warn_log_format("pp discovery: SIGNATURE, the S1 of tx {0} is not signed by its key; output {1} dropped", at);
    }
}

/// Whether the pinned checks take the output an `OUTPUT_MSG_TYPE_ID` message carries. A message that carries none is
/// let through: `process_private_note_msg` stores nothing for it.
unconstrained fn output_taken(
    token: AztecAddress,
    pin: DiscoveryPin,
    tx_hash: Field,
    msg_metadata: u64,
    msg_content: BoundedVec<Field, MAX_MESSAGE_CONTENT_LEN>,
) -> bool {
    let siloed = output_siloed_note_hash(token, msg_metadata, msg_content);
    if siloed.is_none() {
        true
    } else {
        let verdict = output_verdict(token, pin, tx_hash, siloed.unwrap_unchecked());
        if verdict != OUTPUT_TAKEN {
            warn_dropped(verdict, tx_hash, siloed.unwrap_unchecked());
        }
        verdict == OUTPUT_TAKEN
    }
}

/// Whether an `OUTPUT_MSG_TYPE_ID` message names an owner other than `scope`. Its nullifier needs the owner's key,
/// which a sync of `scope` alone cannot read, so going on would fail the sync.
unconstrained fn names_another_owner(
    msg_content: BoundedVec<Field, MAX_MESSAGE_CONTENT_LEN>,
    scope: AztecAddress,
) -> bool {
    (msg_content.len() != 0) & (msg_content.get_unchecked(0) != scope.to_field())
}

/// Every check refuses by returning, never by failing, so one hostile transaction cannot stop a sync.
pub unconstrained fn handle_message(
    contract_address: AztecAddress,
    msg_type_id: u64,
    msg_metadata: u64,
    msg_content: BoundedVec<Field, MAX_MESSAGE_CONTENT_LEN>,
    resolved_tx: ResolvedTx,
    scope: AztecAddress,
) {
    if (msg_type_id == OUTPUT_MSG_TYPE_ID) & !names_another_owner(msg_content, scope) {
        let pin = load_discovery_pin(contract_address);
        let taken = if pin.is_none() {
            note_unpinned_discovery(contract_address);
            true
        } else {
            output_taken(contract_address, pin.unwrap_unchecked(), resolved_tx.tx_hash, msg_metadata, msg_content)
        };
        if taken {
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
}
