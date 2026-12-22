use aztec::{
    context::{NullifierExistenceRequest, PrivateContext, PublicContext},
    keys::getters::{get_nhk_app, get_public_keys, try_get_public_keys},
    macros::notes::custom_note,
    messages::{
        delivery::{do_private_message_delivery, MessageDelivery, OnchainUnconstrainedDelivery},
        logs::partial_note::encode_partial_note_private_message,
    },
    note::{
        note_interface::{NoteHash, NoteType},
        partial_note::DOM_SEP__NOTE_COMPLETION_LOG_TAG,
        utils::{compute_note_hash, compute_note_nullifier},
    },
    protocol::{
        address::AztecAddress,
        hash::{compute_log_tag, compute_siloed_nullifier},
        traits::{Deserialize, Packable, Serialize, ToField},
    },
};
use pp_hash::birth::{note_commitment, request_completion, request_sealed_validity};

/// `value` under a deposit `label`. Only the bridge's mint chooses a label (a pool label); every other output copies it
/// from the notes it spends.
///
/// The hash is the two rounds a partial note takes, so a note completed in public is indistinguishable
/// from one written in private: the first commits to everything but `value`, the second adds the slot and
/// `value`. `value` must stay the last packed field: discovery appends the completion's public fields to
/// the private ones.
#[derive(Deserialize, Eq, Packable, Serialize)]
#[custom_note]
pub struct LabelledNote {
    pub label: Field,
    pub value: u128,
}

impl NoteHash for LabelledNote {
    fn compute_note_hash(self, owner: AztecAddress, storage_slot: Field, randomness: Field) -> Field {
        let partial = PartialLabelledNote { commitment: note_commitment(owner, self.label, randomness) };
        partial.complete_note_hash(storage_slot, self.value)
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

/// A `LabelledNote` that public code paid for: a shield's birth or a paid request, each under a new birth label. Same
/// fields, hash and nullifier; its own type id and slot (`public_notes`) keep it out of `private_balances`, whose notes
/// only the output handler stores.
#[derive(Deserialize, Eq, Packable, Serialize)]
#[custom_note]
pub struct PublicLabelledNote {
    pub label: Field,
    pub value: u128,
}

impl PublicLabelledNote {
    fn as_labelled(self) -> LabelledNote {
        LabelledNote { label: self.label, value: self.value }
    }
}

impl NoteHash for PublicLabelledNote {
    fn compute_note_hash(self, owner: AztecAddress, storage_slot: Field, randomness: Field) -> Field {
        self.as_labelled().compute_note_hash(owner, storage_slot, randomness)
    }

    fn compute_nullifier(
        self,
        context: &mut PrivateContext,
        owner: AztecAddress,
        note_hash_for_nullification: Field,
    ) -> Field {
        self.as_labelled().compute_nullifier(context, owner, note_hash_for_nullification)
    }

    unconstrained fn compute_nullifier_unconstrained(
        self,
        owner: AztecAddress,
        note_hash_for_nullification: Field,
    ) -> Option<Field> {
        self.as_labelled().compute_nullifier_unconstrained(owner, note_hash_for_nullification)
    }
}

/// How a request opening, a spend's change or a bridge mint reaches its own owner. Unconstrained, so the prover picks the
/// ciphertext and tag: a modified prover can tag a message for any account, not only itself, since anyone
/// can make any account a handshake partner, and can leave the message out. An address-derived secret, as
/// the handshake registry stores its own notes: a non-interactive handshake for the owner's own pair would
/// announce itself under a tag derived from the owner's address alone.
pub(crate) fn self_delivery(owner: AztecAddress) -> OnchainUnconstrainedDelivery {
    MessageDelivery::onchain_unconstrained().with_sender(owner).via_address_derived_secret()
}

/// The private fields a request's delivery carries; packs as `PublicLabelledNote`'s leading fields, and completes as one.
#[derive(Packable)]
struct LabelledPartialContent {
    label: Field,
}

impl NoteType for LabelledPartialContent {
    fn get_id() -> Field {
        PublicLabelledNote::get_id()
    }
}

/// A `PublicLabelledNote` whose owner and label are fixed in private and whose value is set once, in
/// public, by whoever proves the request's payment key in private.
#[derive(Deserialize, Eq, Packable, Serialize)]
pub struct PartialLabelledNote {
    pub commitment: Field,
}

impl PartialLabelledNote {
    /// Commits to `owner` and `label` and delivers them to `owner`. `randomness`, fresh for each note, hides
    /// the label and owner from anyone given the commitment, the payer included. The caller must push
    /// `validity(key_hash, intake, eph_x)` from its own entrypoint, or nothing can complete the note.
    pub(crate) fn new(context: &mut PrivateContext, owner: AztecAddress, label: Field, randomness: Field) -> Self {
        let commitment = note_commitment(owner, label, randomness);
        let content = LabelledPartialContent { label };
        do_private_message_delivery(
            context,
            || encode_partial_note_private_message(content, owner, randomness, commitment),
            Option::none(),
            owner,
            self_delivery(owner),
        );
        Self { commitment }
    }

    /// Proves, at the anchor, that this contract opened the request with `key_hash` and ephemeral key `eph_x`
    /// while `intake` was the birth intake. Only a settled opening counts: one from the same transaction is
    /// refused.
    pub(crate) fn assert_valid(self, context: &mut PrivateContext, key_hash: Field, intake: AztecAddress, eph_x: Field) {
        let siloed = compute_siloed_nullifier(context.this_address(), self.validity(key_hash, intake, eph_x));
        context.assert_nullifier_exists(NullifierExistenceRequest::for_settled(siloed));
    }

    /// Writes the note with `value`. Not single-use and unchecked: callers reach it only through a private
    /// step that ran `assert_valid` and pushed `completion_nullifier()`.
    pub(crate) fn complete(self, context: PublicContext, storage_slot: Field, value: u128) {
        // A zero last field is trimmed from a public log, and discovery would then miss the value.
        assert(value != 0, "zero amount");
        let tag = compute_log_tag(self.commitment, DOM_SEP__NOTE_COMPLETION_LOG_TAG);
        context.emit_public_log_unsafe(tag, [storage_slot, value.to_field()]);
        context.push_note_hash(self.complete_note_hash(storage_slot, value));
    }

    /// Binds the payment key's hash, the intake whose address the label's secret derives from, and that
    /// derivation's ephemeral key, so only a key holder can pay, and only under the opening's `E.x`. A payment
    /// anchored after a rotation finds no validity nullifier, and one anchored during a pause fails reading
    /// the intake ("birth intake unset"); one anchored before either reverts in public on "intake changed",
    /// unless the intake is the same one again by then.
    pub(crate) fn validity(self, key_hash: Field, intake: AztecAddress, eph_x: Field) -> Field {
        request_sealed_validity(self.commitment, key_hash, intake, eph_x)
    }

    pub(crate) fn completion_nullifier(self) -> Field {
        request_completion(self.commitment)
    }

    fn complete_note_hash(self, storage_slot: Field, value: u128) -> Field {
        compute_note_hash(storage_slot, [self.commitment, value.to_field()])
    }
}

mod test {
    use super::{LabelledNote, PartialLabelledNote};
    use pp_hash::birth::note_commitment;
    use aztec::{note::note_interface::NoteHash, protocol::{address::AztecAddress, traits::FromField}};

    #[test]
    fn written_and_completed_hashes_agree() {
        let owner = AztecAddress::from_field(50);
        let note = LabelledNote { label: 7, value: 17 };
        let partial = PartialLabelledNote { commitment: note_commitment(owner, 7, 42) };
        assert_eq(note.compute_note_hash(owner, 13, 42), partial.complete_note_hash(13, 17));
    }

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
