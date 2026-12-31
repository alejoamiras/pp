//! Protected outputs: notes whose randomness the client knows before it proves, so an S1 can list their siloed
//! hashes, delivered as the token's own message type, which only its message handler stores.

use crate::note::LabelledNote;
use aztec::{
    context::PrivateContext,
    messages::{
        delivery::{do_private_message_delivery, MessageDeliveryBuilder},
        logs::note::encode_private_note_message_with_msg_type_id,
        msg_type::custom_msg_type_id,
    },
    note::note_interface::{NoteHash, NoteType},
    oracle::{capsules, notes::notify_created_note, offchain_effect::emit_offchain_effect},
    protocol::{address::AztecAddress, hash::{poseidon2_hash_with_separator, sha256_to_field}, traits::{Packable, Serialize}},
    transient::TransientValue,
};

pub global OUTPUT_MSG_TYPE_ID: u64 = custom_msg_type_id(0);

/// Capsule slot, unscoped, of the transaction's output seed: one fresh nonzero field per draft, the same in the
/// simulation and the proof.
pub global OUTPUT_SEED_CAPSULE: Field = sha256_to_field("PP_LABELLED_TOKEN::OUTPUT_SEED".as_bytes());

/// The transaction's next output index. Read and written only by `next_output_randomness`.
global OUTPUT_INDEX_SLOT: Field = sha256_to_field("PP_LABELLED_TOKEN::OUTPUT_INDEX".as_bytes());

/// The ASCII word "pvr1".
pub global DOM_SEP__PP_OUTPUT_RANDOMNESS: u32 = 0x70767231;

/// Tags the offchain effect each protected output emits, among every contract's effects in a simulation.
pub global OUTPUT_EFFECT_ID: Field = sha256_to_field("PP_LABELLED_TOKEN::OUTPUT_EFFECT".as_bytes());

/// What a simulation reports of each protected output, for the client to list in its S1 request.
#[derive(Serialize)]
pub struct OutputEffect {
    pub id: Field,
    pub owner: AztecAddress,
    pub storage_slot: Field,
    pub randomness: Field,
    pub label: Field,
    pub value: u128,
}

/// `poseidon2([seed, k])` under `DOM_SEP__PP_OUTPUT_RANDOMNESS` for the transaction's `k`-th output, `k` counted by a
/// value every call frame of this token shares within one transaction. Fails without the seed capsule, or with a zero
/// seed.
pub unconstrained fn next_output_randomness(token: AztecAddress) -> Field {
    let seed: Option<Field> = capsules::load(token, OUTPUT_SEED_CAPSULE, AztecAddress::zero());
    assert(seed.is_some(), "no output seed");
    let seed = seed.unwrap();
    assert(seed != 0, "zero output seed");
    let index = TransientValue::at(OUTPUT_INDEX_SLOT);
    let k: Field = index.read().unwrap_or(0);
    index.store(k + 1);
    poseidon2_hash_with_separator([seed, k], DOM_SEP__PP_OUTPUT_RANDOMNESS)
}

/// Writes `note` to `owner` at `storage_slot`, as `create_note` does but with the next output randomness, reports it
/// in an offchain effect and delivers it as an `OUTPUT_MSG_TYPE_ID` message.
///
/// `create_note` hashes the side-effect counter into the randomness, which keeps pending note hashes distinct; this
/// cannot, since the S1 lists the hashes before the proof. Distinctness holds for an honest prover through the
/// transaction-wide index; discovery under a hub's link and the policy both refuse an output its transaction holds twice.
pub fn insert_output<D>(context: &mut PrivateContext, owner: AztecAddress, storage_slot: Field, note: LabelledNote, delivery: D)
where
    D: MessageDeliveryBuilder,
{
    // Safety: the S1 signs the resulting siloed hash, so a prover that picks other randomness writes a note no S1
    // lists.
    let randomness = unsafe { next_output_randomness(context.this_address()) };
    assert(randomness != 0, "zero randomness");
    let counter = context.get_side_effect_counter();
    let note_hash = note.compute_note_hash(owner, storage_slot, randomness);
    notify_created_note(owner, storage_slot, randomness, LabelledNote::get_id(), note.pack(), note_hash, counter);
    // Safety: a report to the prover's own client, which checks the proof against the S1 it requested.
    unsafe {
        emit_offchain_effect(
            OutputEffect { id: OUTPUT_EFFECT_ID, owner, storage_slot, randomness, label: note.label, value: note.value },
        );
    }
    context.push_note_hash(note_hash);
    do_private_message_delivery(
        context,
        || encode_private_note_message_with_msg_type_id(OUTPUT_MSG_TYPE_ID, note, owner, storage_slot, randomness),
        Option::some(counter),
        owner,
        delivery,
    );
}
