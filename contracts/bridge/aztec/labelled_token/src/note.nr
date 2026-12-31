use aztec::{
    context::PrivateContext,
    keys::getters::{get_nhk_app, get_public_keys, try_get_public_keys},
    macros::notes::custom_note,
    messages::delivery::{MessageDelivery, OnchainUnconstrainedDelivery},
    note::{note_interface::NoteHash, utils::{compute_note_hash, compute_note_nullifier}},
    protocol::{address::AztecAddress, traits::{Deserialize, Packable, Serialize, ToField}},
};
use pp_hash::note::note_commitment;

/// `value` under a deposit `label`. Only the bridge's mint chooses a label (a pool label); every other output copies it
/// from the notes it spends.
///
/// The hash takes two rounds: `note_commitment` binds the owner and the label under the randomness, then the slot and
/// `value` are added. `@pp/bridge-spec/note-commitment` and the policy compute the same hash, so it is frozen.
#[derive(Deserialize, Eq, Packable, Serialize)]
#[custom_note]
pub struct LabelledNote {
    pub label: Field,
    pub value: u128,
}

impl NoteHash for LabelledNote {
    fn compute_note_hash(self, owner: AztecAddress, storage_slot: Field, randomness: Field) -> Field {
        compute_note_hash(storage_slot, [note_commitment(owner, self.label, randomness), self.value.to_field()])
    }

    fn compute_nullifier(
        self,
        context: &mut PrivateContext,
        owner: AztecAddress,
        note_hash_for_nullification: Field,
    ) -> Field {
        let secret = context.request_nhk_app(get_public_keys(owner).npk_m_hash);
        compute_note_nullifier(note_hash_for_nullification, [secret])
    }

    unconstrained fn compute_nullifier_unconstrained(
        self,
        owner: AztecAddress,
        note_hash_for_nullification: Field,
    ) -> Option<Field> {
        try_get_public_keys(owner).map(|keys| {
            compute_note_nullifier(note_hash_for_nullification, [get_nhk_app(keys.npk_m_hash)])
        })
    }
}

/// How a spend's change or a bridge mint reaches its own owner. Unconstrained, so the prover picks the ciphertext and
/// tag: a modified prover can tag a message for any account, not only itself, since anyone can make any account a
/// handshake partner, and can leave the message out. An address-derived secret, as the handshake registry stores its
/// own notes: a non-interactive handshake for the owner's own pair would announce itself under a tag derived from the
/// owner's address alone.
pub(crate) fn self_delivery(owner: AztecAddress) -> OnchainUnconstrainedDelivery {
    MessageDelivery::onchain_unconstrained().with_sender(owner).via_address_derived_secret()
}

mod test {
    use super::LabelledNote;
    use aztec::{note::note_interface::NoteHash, protocol::{address::AztecAddress, traits::FromField}};

    /// A value computed before the commitment moved to `pp_hash`: every note already written keeps its hash.
    #[test]
    fn note_hash_is_unchanged() {
        let note = LabelledNote { label: 7, value: 17 };
        assert_eq(
            note.compute_note_hash(AztecAddress::from_field(50), 13, 42),
            0x0b7d6c6d0fe1156046658f69555c26b40549b356ed149db53ff38945a6c97f14,
        );
    }

    /// Each input alone moves the note's hash.
    #[test]
    fn note_hash_binds_label_owner_and_randomness() {
        let owner = AztecAddress::from_field(50);
        let note = LabelledNote { label: 7, value: 17 };
        let h = note.compute_note_hash(owner, 13, 42);
        assert(h != LabelledNote { label: 8, value: 17 }.compute_note_hash(owner, 13, 42), "label");
        assert(h != note.compute_note_hash(AztecAddress::from_field(51), 13, 42), "owner");
        assert(h != note.compute_note_hash(owner, 13, 43), "randomness");
        assert(h != LabelledNote { label: 7, value: 18 }.compute_note_hash(owner, 13, 42), "value");
        assert(h != note.compute_note_hash(owner, 14, 42), "storage slot");
    }
}
