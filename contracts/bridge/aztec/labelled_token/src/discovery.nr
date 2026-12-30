//! The token's message discovery. Without a discovery pin, the handler stores each protected output an
//! `OUTPUT_MSG_TYPE_ID` message names, as a standard note message would. With one, it stores an output only if the S1
//! its transaction publishes passes every `output_refusal` check against the pin, and drops it otherwise. A later spend
//! is held to the same checks, save that it proves its key's registration with a witness of its own while discovery
//! needs the S1 to name that registration's index. Standard and partial note messages go through the contract's own
//! compute functions, which store only a `PublicLabelledNote` in `public_notes`.

use crate::{LabelledToken, note::{LabelledNote, PublicLabelledNote}, outputs::OUTPUT_MSG_TYPE_ID};
use asp_registry::label_check::SPEND_WINDOW;
use aztec::{
    messages::{
        discovery::private_notes::process_private_note_msg, encoding::MAX_MESSAGE_CONTENT_LEN,
        logs::note::MAX_NOTE_PACKED_LEN, processing::ResolvedTx,
    },
    note::note_interface::{NoteHash, NoteType},
    oracle::{
        execution::get_utility_context, get_l1_to_l2_membership_witness::try_get_l1_to_l2_membership_witness,
        get_membership_witness::get_maybe_block_hash_membership_witness, message_processing::get_tx_effect,
    },
    protocol::{
        abis::block_header::BlockHeader,
        address::AztecAddress,
        constants::ARCHIVE_HEIGHT,
        hash::{compute_siloed_note_hash, compute_siloed_private_log_first_field},
        merkle_tree::root::root_from_sibling_path,
        traits::{FromField, Hash, Packable, ToField},
    },
    utils::array::{subarray, subbvec},
};
use crate::discovery_pin::{load_discovery_pin, note_unpinned_discovery};
use aztec::protocol::logging::warn_log_format;
use pp_hash::{
    validity::{
        ChainView, DiscoveryPin, OUTPUT_TAKEN, output_refusal, REFUSED_ANCHOR, REFUSED_DA, REFUSED_EXPIRED,
        REFUSED_HELD, REFUSED_LINK, REFUSED_LISTING, REFUSED_NULLIFIERS, REFUSED_REGISTRATION,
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

/// The PXE serves a header by number, but aztec-nr exposes it only to private functions.
#[oracle(aztec_utl_getBlockHeader)]
unconstrained fn get_block_header_oracle(_block_number: u32) -> BlockHeader {}

/// The number of the block with hash `block_hash` if the archive of `header` holds it; zero, an empty leaf's value,
/// is no block's. A witness is taken only once it folds to that archive's root at a leaf the archive has filled, so the
/// number is checked, never trusted; a witness that does not is a read that failed, and fails.
pub(crate) unconstrained fn archived_block(header: BlockHeader, block_hash: Field) -> Option<u32> {
    if block_hash == 0 {
        Option::none()
    } else {
        get_maybe_block_hash_membership_witness(header, block_hash).map(|w| {
            let index = w.leaf_index as u64;
            let filled = (index as Field == w.leaf_index)
                & (index < (1 << ARCHIVE_HEIGHT as u64))
                & (index < header.last_archive.next_available_leaf_index as u64);
            assert(
                filled & (root_from_sibling_path(block_hash, w.leaf_index, w.sibling_path) == header.last_archive.root),
                "pp discovery: the archive witness of a block does not fold to the synced archive",
            );
            w.leaf_index as u32
        })
    }
}

/// The time of block `number`, read only from a header that hashes to `block_hash`.
pub(crate) unconstrained fn block_time(number: u32, block_hash: Field) -> u64 {
    let header = get_block_header_oracle(number);
    assert(header.hash() == block_hash, "pp discovery: a block header does not hash to its block's hash");
    header.timestamp()
}

/// `output_refusal` of the output with siloed note hash `siloed_note_hash` in transaction `tx`, against this PXE's
/// synced header, its L1→L2 tree and its archive. The PXE resolved `tx` at or below that header, from a log or a
/// receipt, so an effect the node does not return is a read that failed, and fails: a node whose receipts lag its
/// logs, or a reorg between the two reads, would otherwise drop the output for good once the PXE stops re-reading
/// its log.
pub(crate) unconstrained fn output_verdict(
    token: AztecAddress,
    pin: DiscoveryPin,
    tx: ResolvedTx,
    siloed_note_hash: Field,
) -> u8 {
    let effect = get_tx_effect(tx.tx_hash).expect(
        f"pp discovery: the node returned no effect of a resolved transaction",
    );
    let header = get_utility_context().block_header();
    output_refusal(
        pin,
        siloed_note_hash,
        effect,
        compute_siloed_private_log_first_field(token, VALIDITY_DA_TAG_V1),
        header.chain_id(),
        header.version(),
        header.state.l1_to_l2_message_tree.root,
        |leaf| try_get_l1_to_l2_membership_witness(leaf, Option::none()),
        ChainView {
            archived: |block_hash| archived_block(header, block_hash),
            time_of: block_time,
            landed: (tx.block_number, tx.block_hash),
            spend_window: SPEND_WINDOW,
        },
    )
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
    } else if verdict == REFUSED_HELD {
        warn_log_format("pp discovery: HELD, tx {0} does not hold output {1} once", at);
    } else if verdict == REFUSED_NULLIFIERS {
        warn_log_format("pp discovery: NULLIFIERS, tx {0} lacks a nullifier its S1 requires; output {1} dropped", at);
    } else if verdict == REFUSED_REGISTRATION {
        warn_log_format("pp discovery: REGISTRATION, the S1 key of tx {0} is not registered; output {1} dropped", at);
    } else if verdict == REFUSED_ANCHOR {
        warn_log_format("pp discovery: ANCHOR, the S1 anchor of tx {0} is no block of this chain; output {1} dropped", at);
    } else if verdict == REFUSED_EXPIRED {
        warn_log_format("pp discovery: EXPIRED, tx {0} landed after its S1's window; output {1} dropped", at);
    } else {
        warn_log_format("pp discovery: SIGNATURE, the S1 of tx {0} is not signed by its key; output {1} dropped", at);
    }
}

/// Whether the pinned checks take the output an `OUTPUT_MSG_TYPE_ID` message carries. A message that carries none is
/// let through: `process_private_note_msg` stores nothing for it.
unconstrained fn output_taken(
    token: AztecAddress,
    pin: DiscoveryPin,
    tx: ResolvedTx,
    msg_metadata: u64,
    msg_content: BoundedVec<Field, MAX_MESSAGE_CONTENT_LEN>,
) -> bool {
    let siloed = output_siloed_note_hash(token, msg_metadata, msg_content);
    if siloed.is_none() {
        true
    } else {
        let verdict = output_verdict(token, pin, tx, siloed.unwrap_unchecked());
        if verdict != OUTPUT_TAKEN {
            warn_dropped(verdict, tx.tx_hash, siloed.unwrap_unchecked());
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

/// Every check refuses by returning, so one hostile transaction cannot stop a sync. A read of this PXE's own chain
/// that fails (no header, no effect of a resolved transaction, a witness that does not fold) fails the sync instead,
/// which the next sync retries: taking it for a refusal would drop a valid output for good.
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
            output_taken(contract_address, pin.unwrap_unchecked(), resolved_tx, msg_metadata, msg_content)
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
