pub mod balance_set;
mod discovery;
pub mod discovery_pin;
pub mod note;
pub mod outputs;
pub mod parts;
pub mod public_notes;
mod test;
pub mod validity;

use aztec::macros::aztec;

/// A token whose every private note carries a deposit label. Value enters `private_balances` only through the bridge's
/// mint (a pool label), and `public_notes` only from public balances, through a shield or a paid request (a new birth
/// label). The bridge's ragequit burn reads no registry, so a holder can always leave with the `private_balances` notes
/// its wallet can find; `public_notes` go back to the public balance. The leading `::` names the crate,
/// which the imported `aztec` macro shadows.
#[aztec(::aztec::macros::AztecConfig::new().custom_message_handler(crate::discovery::handle_message))]
pub contract LabelledToken {
    use crate::{
        balance_set::{delivery, LabelledBalanceSet, LABELS_PER_PAGE, MAX_LABELS, VALUES_PER_PAGE},
        discovery::{public_note_hash, public_note_nullifier},
        discovery_pin::{load_discovery_pin, unpinned_discovery_ran, write_discovery_pin},
        note::{PartialLabelledNote, self_delivery},
        parts::LabelPart,
        public_notes::PublicNoteSet,
        validity::{load_validity_anchor, load_validity_payload},
    };
    use asp_registry::{AspRootRegistry, update_lock::lock_class_updates};
    use asp_registry::label_check::{
        assert_live, birth_intake_at_anchor, check_label, check_labels, expire_at_anchor, INTAKE_WINDOW, LabelPath,
    };
    use aztec::{
        context::PrivateContext,
        keys::{
            ecdh_shared_secret::{compute_app_siloed_shared_secret, derive_ecdh_shared_secret},
            ephemeral::generate_positive_ephemeral_key_pair,
        },
        macros::{
            events::event,
            functions::{external, initializer, internal, only_self, view},
            storage::storage,
        },
        messages::{discovery::NoteHashAndNullifier, logs::note::MAX_NOTE_PACKED_LEN},
        oracle::{random::random, shared_secret::get_shared_secret},
        protocol::{
            address::{AztecAddress, EthAddress},
            hash::{compute_siloed_note_hash, compute_unique_note_hash},
            traits::{Deserialize, FromField, Hash, Packable, Serialize},
        },
        state_vars::{Map, Owned, PublicImmutable, PublicMutable, StateVariable},
        utils::point::point_from_x_coord_and_sign,
    };
    use compressed_string::FieldCompressedString;
    use pp_hash::birth::{
        birth_id, birth_label, birth_nullifier, request_ephemeral_nullifier, request_key_hash, request_label,
        request_secret,
    };
    use pp_hash::validity::DiscoveryPin;
    use pp_hash::validity_da::{
        MAX_VALIDITY_CHUNKS, VALIDITY_ANCHOR_INDEX, VALIDITY_DA_TAG_V1, validity_chunk, validity_chunk_count,
        validity_header,
    };

    /// The private side of a public balance change in `Transfer`, as in aztec-standards.
    global PRIVATE_ADDRESS_MAGIC_VALUE: AztecAddress =
        AztecAddress::from_field(0x1ea7e01501975545617c2e694d931cb576b691a4a867fed81ebd3264);

    #[event]
    struct Transfer {
        from: AztecAddress,
        to: AztecAddress,
        amount: u128,
    }

    /// A shield's birth, for the registry's birth intake only: enough to recompute the label and match
    /// the shield's `ShieldDebited`.
    #[event]
    struct BirthAnnouncement {
        label: Field,
        secret: Field,
        /// The payer, whom `ShieldDebited` names; the note may belong to another account.
        owner: AztecAddress,
        amount: u128,
    }

    /// The public side of a shield. `birth_id` ties it to one announcement without naming the label;
    /// once the birth tree admits the label, its new leaf can link the two, and batching approvals only
    /// narrows that.
    #[event]
    struct ShieldDebited {
        birth_id: Field,
        owner: AztecAddress,
        amount: u128,
    }

    /// The request's code, back to the recipient who opened it: a wallet's send returns no private return
    /// value. The opener's own prover delivers it to the opener only (see `self_delivery`), and `label` and
    /// `randomness` open the commitment, so anyone who reads this event can test which account the request
    /// pays. The code a payer needs is `commitment`, `key` and `eph_x`.
    #[event]
    struct RequestOpened {
        commitment: Field,
        key: Field,
        label: Field,
        randomness: Field,
        eph_x: Field,
    }

    /// The public side of a paid request: the payer, the amount, the commitment it completed, the x of the
    /// request's ephemeral key and the birth intake the payment checked, the registry's at the time. The
    /// commitment hides the recipient and the label from all but whoever reads the request's `RequestOpened`;
    /// that intake derives the label from `eph_x` and its own address secret, and a root post that adds only
    /// the label's leaf can tie this payment to that leaf.
    #[event]
    struct RequestPaid {
        commitment: Field,
        payer: AztecAddress,
        amount: u128,
        eph_x: Field,
        intake: AztecAddress,
    }

    /// Read together in private, so one immutable holds both. `registry` is zero in a generation that
    /// has no checked spends or shields.
    #[derive(Deserialize, Eq, Packable, Serialize)]
    pub struct Config {
        pub minter: AztecAddress,
        pub registry: AztecAddress,
    }

    #[storage]
    struct Storage<Context> {
        name: PublicImmutable<FieldCompressedString, Context>,
        symbol: PublicImmutable<FieldCompressedString, Context>,
        decimals: PublicImmutable<u8, Context>,
        config: PublicImmutable<Config, Context>,
        private_balances: Owned<LabelledBalanceSet<Context>, Context>,
        public_balances: Map<AztecAddress, PublicMutable<u128, Context>, Context>,
        public_notes: Owned<PublicNoteSet<Context>, Context>,
    }

    /// The hub derives this token's address from these arguments, so their order and types are
    /// fixed for every generation.
    #[external("public")]
    #[initializer]
    fn constructor(
        name: str<31>,
        symbol: str<31>,
        decimals: u8,
        minter: AztecAddress,
        registry: AztecAddress,
    ) {
        assert(!minter.is_zero(), "zero minter");
        self.storage.name.initialize(FieldCompressedString::from_string(name));
        self.storage.symbol.initialize(FieldCompressedString::from_string(symbol));
        self.storage.decimals.initialize(decimals);
        self.storage.config.initialize(Config { minter, registry });
        lock_class_updates(self.context);
    }

    /// Mints a note under the pool label `label` to `to`. No public state: the amount stays private. The note
    /// is delivered unproved under `to`'s own secret (`add_own`), which a stock wallet writes only for an
    /// account whose keys it holds (a stock PXE refuses to prove the call otherwise) and a prover given the
    /// transaction's witness can write unusably. The token cannot check who proves it; its minter
    /// mints only to its caller (the hub's `claim_from_pool`), so a claimer must be an account whose wallet
    /// holds its keys, as spending the note requires anyway.
    #[external("private")]
    fn mint_from_bridge(to: AztecAddress, amount: u128, label: Field) {
        assert_minter(self.msg_sender(), self.storage.config.read().minter);
        assert(amount != 0, "zero amount");
        assert(label != 0, "zero label");
        assert_deliverable(to);
        self.storage.private_balances.at(to).add_own(label, amount);
    }

    /// Burns `amount` of `from`'s `label` notes for the bridge's exit. It reads no registry and sets
    /// no expiry, so it works whatever the registry's state. The change keeps the label.
    #[external("private")]
    fn burn_for_exit(from: AztecAddress, amount: u128, label: Field) {
        assert_minter(self.msg_sender(), self.storage.config.read().minter);
        assert(amount != 0, "zero amount");
        self.storage.private_balances.at(from).sub(label, amount);
    }

    /// Burns `amount` of `from`'s `label` notes for the bridge's screened exit, under `unshield`'s
    /// check: `path` proves the label at the anchor, and the public step requires the anchored root to
    /// still be current. The change keeps the label; nothing public names `from`.
    #[external("private")]
    fn burn_checked_for_exit(from: AztecAddress, amount: u128, label: Field, path: LabelPath) {
        assert_minter(self.msg_sender(), self.storage.config.read().minter);
        // The burn, its change and the caller's message must all revert with the public step.
        assert_revertible(self.context);
        let anchored_root = self.internal._checked_debit(from, amount, label, path);
        self.enqueue_self.finish_checked_burn(anchored_root);
    }

    /// `burn_checked_for_exit` for two of `from`'s labels, both checked against one root read: the hub's
    /// exit pair burns their sum under one message and one ticket. Refused in the setup phase and for a
    /// zero part.
    #[external("private")]
    fn burn_checked_pair(from: AztecAddress, parts: [LabelPart; 2]) {
        assert_minter(self.msg_sender(), self.storage.config.read().minter);
        // As for one label: the burns, their change and the caller's message revert with the public step.
        assert_revertible(self.context);
        let anchored_root = self.internal._checked_debit_pair(from, parts, 0);
        self.enqueue_self.finish_checked_burn(anchored_root);
    }

    #[external("public")]
    #[only_self]
    fn finish_checked_burn(anchored_root: Field) {
        self.internal._assert_root_live(anchored_root);
    }

    /// Pays `amount` of the caller's `label` notes to `to`. `path` proves `label` against either live root
    /// of the registry's record at the anchor; the recipient's note and the change keep the label.
    #[external("private")]
    fn transfer_private(to: AztecAddress, amount: u128, label: Field, path: LabelPath) {
        assert(!to.is_zero(), "zero recipient");
        assert_deliverable(to);
        let _ = self.internal._checked_debit(self.msg_sender(), amount, label, path);
        self.storage.private_balances.at(to).add(label, amount);
    }

    /// Pays `to` from two of the caller's labels in one call: each part as `transfer_private` pays it, both
    /// labels checked against one root read. Both parts must pay. The notes spent and the two deliveries
    /// share the call's 16 nullifiers, so at most 14 notes fit; more fail with "too many notes" before any
    /// write.
    #[external("private")]
    fn transfer_private_pair(to: AztecAddress, parts: [LabelPart; 2]) {
        assert(!to.is_zero(), "zero recipient");
        assert_deliverable(to);
        // Each delivery to `to` pushes one sequence nullifier in this call; a first contact's handshake
        // runs in a nested call.
        let _ = self.internal._checked_debit_pair(self.msg_sender(), parts, 2);
        let recipient = self.storage.private_balances.at(to);
        recipient.add(parts[0].label, parts[0].amount);
        recipient.add(parts[1].label, parts[1].amount);
    }

    /// Pays `to` from up to `MAX_LABELS` of the caller's labels, all or nothing. Slot `i` pays
    /// `amounts[i]` of `labels[i]` as `transfer_private` does, in its own nested call; a zero amount
    /// leaves the slot unused. A label may fill several slots: each conserves value within the label.
    #[external("private")]
    fn transfer_private_labels(
        to: AztecAddress,
        amounts: [u128; MAX_LABELS],
        labels: [Field; MAX_LABELS],
        paths: [LabelPath; MAX_LABELS],
    ) {
        assert(!to.is_zero(), "zero recipient");
        assert_deliverable(to);
        let owner = self.msg_sender();
        let mut used = 0;
        for i in 0..MAX_LABELS {
            if amounts[i] != 0 {
                self.call_self.pay_label(owner, to, amounts[i], labels[i], paths[i]);
                used += 1;
            }
        }
        assert(used != 0, "zero amount");
    }

    /// Spends `owner`'s notes with no authorization witness. Its one caller, `transfer_private_labels`,
    /// passes its own caller as `owner`; any other caller would be a theft path.
    #[external("private")]
    #[only_self]
    fn pay_label(owner: AztecAddress, to: AztecAddress, amount: u128, label: Field, path: LabelPath) {
        let _ = self.internal._checked_debit(owner, amount, label, path);
        self.storage.private_balances.at(to).add(label, amount);
    }

    /// Moves `amount` of the caller's `label` notes to its public balance. The public step checks at
    /// inclusion that the root the spend proved against is still live; a post that drops a label from
    /// either list, or two posts, revert the credit and the spend together.
    #[external("private")]
    fn unshield(amount: u128, label: Field, path: LabelPath) {
        // The spend, its change and the queued credit must all be revertible, or a failed public
        // step could not undo them.
        assert_revertible(self.context);
        let owner = self.msg_sender();
        let anchored_root = self.internal._checked_debit(owner, amount, label, path);
        self.enqueue_self.finish_unshield(owner, amount, anchored_root);
    }

    /// `unshield` for two of the caller's labels, both checked against one root read: one public credit of
    /// their sum, so no public call names either part (the transaction's note counts remain public).
    /// Refused in the setup phase, for a zero part and for a sum past the u128 limit.
    #[external("private")]
    fn unshield_pair(parts: [LabelPart; 2]) {
        // As for one label: the spends, their change and the queued credit must all be revertible.
        assert_revertible(self.context);
        // Summed before any write: an overflow fails like a check.
        let sum = parts[0].amount + parts[1].amount;
        let owner = self.msg_sender();
        let anchored_root = self.internal._checked_debit_pair(owner, parts, 0);
        self.enqueue_self.finish_unshield(owner, sum, anchored_root);
    }

    #[external("public")]
    #[only_self]
    fn finish_unshield(owner: AztecAddress, amount: u128, anchored_root: Field) {
        self.internal._assert_root_live(anchored_root);
        self.internal._credit_public(owner, amount);
        self.emit(Transfer { from: PRIVATE_ADDRESS_MAGIC_VALUE, to: owner, amount });
    }

    /// Moves `amount` of the caller's public balance into a public note for `to` under a new birth label, and
    /// announces the label to the registry's birth intake. The label, the debit, the birth nullifier
    /// and the announcement name the caller; only the note goes to `to`, whose way out is `unshield_public_notes`.
    #[external("private")]
    fn shield(to: AztecAddress, amount: u128) {
        // The note, the birth nullifier and the announcement must revert with the public debit.
        assert_revertible(self.context);
        assert(!to.is_zero(), "zero recipient");
        assert_deliverable(to);
        assert(amount != 0, "zero amount");
        let payer = self.msg_sender();
        // Safety: the prover picks the secret. A repeated one hits the birth nullifier; a guessable one
        // links the label to this debit from the debit alone.
        let secret = unsafe { random() };
        let label = birth_label(self.address, payer, amount, secret);
        // The bridge's settlement encoder rejects a zero label: such a note could never exit.
        assert(label != 0, "zero label");
        self.enqueue_self.debit_for_shield(payer, amount, birth_id(label, secret));
        // The hub's sole-consumer guard pins this statement and `shield`'s header; change them with its exemption.
        self.context.push_nullifier_unsafe(birth_nullifier(payer, secret));
        // Read at the anchor, so an intake rotation reaches proofs anchored after it; the expiry bounds
        // how long an older proof still announces to the old intake.
        let intake = birth_intake_at_anchor(self.context, self.storage.config.read().registry);
        // As for a note: an announcement to an off-curve address is encrypted to a random key.
        assert(intake.is_valid(), "invalid intake");
        // A first note from the caller to `to` carries a handshake that `to`'s address tags, in the same
        // transaction as the debit that names the caller: whoever knows `to` can link the two.
        self.storage.public_notes.at(to).add(label, amount, delivery());
        let _ = expire_at_anchor(self.context, INTAKE_WINDOW);
        self.emit(BirthAnnouncement { label, secret, owner: payer, amount }).deliver_to(intake, delivery());
    }

    /// Opens a request to pay the caller: a public note under a new birth label whose amount its payer sets later.
    /// Returns the commitment; the code a payer needs is the commitment, the payment key and `E.x`, delivered
    /// back in `RequestOpened`. None of them reveals the caller or the label, though a root post that adds
    /// only the label's leaf can tie it to the payment. Nothing goes to the registry's birth intake: the
    /// label's secret is an ECDH between a fresh key `E` and the intake's address, so the intake derives the
    /// label from the payment's `E.x` alone, and the label spends once the registry's root admits it. The
    /// opening's two messages to the caller go out on the caller's own tag sequence for this token, so an
    /// opening that takes the tag index of another self-delivery of this token in a transaction that names
    /// the caller in public (an unshield that leaves change, a spend whose fee the caller pays from its own
    /// balance) shares a tag with it, and the payer, who can find the opening from the code, can then infer
    /// the caller. When the other transaction is an exit that leaves change (a ragequit or a private exit),
    /// the payer learns the Ethereum payee its ticket names.
    #[external("private")]
    fn open_request() -> Field {
        // Out of the setup phase, so nothing an opening writes outlives a reverted app phase.
        assert_revertible(self.context);
        let owner = self.msg_sender();
        assert_deliverable(owner);
        let intake = birth_intake_at_anchor(self.context, self.storage.config.read().registry);
        // An off-curve intake has no address secret: nobody could derive the label.
        let intake_point = intake.to_address_point();
        assert(intake_point.is_some(), "invalid intake");
        // A reused `E` repeats the label: the payment's nullifier over `E.x` then lets only one of its
        // requests be paid.
        let (eph_sk, eph_pk) = generate_positive_ephemeral_key_pair();
        let shared = derive_ecdh_shared_secret(eph_sk, intake_point.unwrap().inner);
        let label = request_label(self.address, request_secret(compute_app_siloed_shared_secret(shared, self.address)));
        assert(label != 0, "zero label");
        // Safety: the recipient proves this. A guessable key lets its guesser pay, which only spends the request.
        let key = unsafe { random() };
        // Safety: the owner proves this, and a guessable value only exposes its own label and address.
        let randomness = unsafe { random() };
        let partial = PartialLabelledNote::new(self.context, owner, label, randomness);
        let key_hash = request_key_hash(key);
        self.context.push_nullifier_unsafe(partial.validity(key_hash, intake, eph_pk.x));
        self.emit(RequestOpened { commitment: partial.commitment, key, label, randomness, eph_x: eph_pk.x })
            .deliver_to(owner, self_delivery(owner));
        partial.commitment
    }

    /// Pays `amount` of the caller's public balance into the request `commitment`, given its payment `key`
    /// and `eph_x`. The key stays private: the public step sees the commitment, `eph_x`, the payer and the
    /// amount. A request, and every request that shares its `eph_x` and so its label, is paid once, and
    /// only while the registry's intake is the one its label derives from.
    #[external("private")]
    fn pay_request(commitment: Field, key: Field, eph_x: Field, amount: u128) {
        // The nullifiers must revert with the public step, so a failed payment leaves the request payable.
        assert_revertible(self.context);
        assert(amount != 0, "zero amount");
        // No expiry: `finish_pay_request` reverts unless this intake equals the registry's when it runs.
        let intake = birth_intake_at_anchor(self.context, self.storage.config.read().registry);
        let partial = PartialLabelledNote { commitment };
        partial.assert_valid(self.context, request_key_hash(key), intake, eph_x);
        self.context.push_nullifier_unsafe(partial.completion_nullifier());
        self.context.push_nullifier_unsafe(request_ephemeral_nullifier(eph_x));
        self.enqueue_self.finish_pay_request(commitment, eph_x, self.msg_sender(), amount, intake);
    }

    #[external("public")]
    #[only_self]
    fn finish_pay_request(commitment: Field, eph_x: Field, payer: AztecAddress, amount: u128, intake: AztecAddress) {
        let current = AspRootRegistry::at(self.storage.config.read().registry).get_birth_intake().view(
            self.context,
        );
        assert(current == intake, "intake changed");
        PartialLabelledNote { commitment }.complete(self.context, self.storage.public_notes.get_storage_slot(), amount);
        self.internal._debit_public(payer, amount);
        self.emit(RequestPaid { commitment, payer, amount, eph_x, intake });
        self.emit(Transfer { from: payer, to: PRIVATE_ADDRESS_MAGIC_VALUE, amount });
    }

    /// Moves `amount` of the caller's `label` public notes to its public balance; the change stays in `public_notes`.
    /// No label check: all of their value entered from public balances.
    #[external("private")]
    fn unshield_public_notes(amount: u128, label: Field) {
        // The spend, its change and the queued credit must revert together.
        assert_revertible(self.context);
        assert(amount != 0, "zero amount");
        let owner = self.msg_sender();
        self.storage.public_notes.at(owner).sub(label, amount);
        self.enqueue_self.finish_unshield_public_notes(owner, amount);
    }

    #[external("public")]
    #[only_self]
    fn finish_unshield_public_notes(owner: AztecAddress, amount: u128) {
        self.internal._credit_public(owner, amount);
        self.emit(Transfer { from: PRIVATE_ADDRESS_MAGIC_VALUE, to: owner, amount });
    }

    #[external("public")]
    #[only_self]
    fn debit_for_shield(owner: AztecAddress, amount: u128, birth_id: Field) {
        self.internal._debit_public(owner, amount);
        self.emit(ShieldDebited { birth_id, owner, amount });
        self.emit(Transfer { from: owner, to: PRIVATE_ADDRESS_MAGIC_VALUE, amount });
    }

    /// Moves `amount` of the caller's public balance to `to`.
    #[external("public")]
    fn transfer_public(to: AztecAddress, amount: u128) {
        assert(!to.is_zero(), "zero recipient");
        // Only protocol contracts sit off the curve, and none calls this token: a credit there is stranded.
        assert(to.is_valid(), "invalid recipient");
        // `Transfer` to the sentinel would read as a move into private balances.
        assert(to != PRIVATE_ADDRESS_MAGIC_VALUE, "private sentinel recipient");
        assert(amount != 0, "zero amount");
        let from = self.msg_sender();
        self.internal._debit_public(from, amount);
        self.internal._credit_public(to, amount);
        self.emit(Transfer { from, to, amount });
    }

    /// Publishes the S1 the client left in capsule `VALIDITY_PAYLOAD_CAPSULE`, laid out as `validityLogsV1`: a header
    /// and the payload's chunks, all from this one call. Any account may publish one; readers check its signature. A
    /// transaction carries at most one: decoders refuse a second header under the tag.
    ///
    /// The S1's anchor must be a block of this transaction's own chain: the header at the number in
    /// `VALIDITY_ANCHOR_CAPSULE`, this transaction's anchor or a block its archive holds, must hash to the payload's
    /// `anchorBlockHash`. A transaction proven on a branch that dropped the S1's anchor therefore cannot be built, and
    /// no output is minted under an S1 that no canonical archive can confirm.
    #[external("private")]
    fn emit_validity() {
        // Safety: data availability only. Readers check what is published as an S1 on its own (its signature over the
        // body, its signer's registration, its lists against this transaction), so another payload passes only as an
        // S1 those checks accept. Its anchor alone is also checked here, below.
        let loaded = unsafe { load_validity_payload(self.address) };
        assert(loaded.is_some(), "no validity payload");
        let payload = loaded.unwrap();
        assert(payload.len() != 0, "empty validity payload");
        // Safety: a hint. The header is proved at that number, and its hash must be the payload's anchor.
        let anchor = unsafe { load_validity_anchor(self.address) };
        assert(anchor.is_some(), "no validity anchor");
        let anchor_header = self.context.get_block_header_at(anchor.unwrap());
        assert(
            anchor_header.hash() == payload.get(VALIDITY_ANCHOR_INDEX),
            "S1 anchor not in this transaction's archive",
        );
        let mut header = BoundedVec::new();
        header.extend_from_array(validity_header(payload));
        self.context.emit_private_log_unsafe(VALIDITY_DA_TAG_V1, header);
        let count = validity_chunk_count(payload);
        for c in 0..MAX_VALIDITY_CHUNKS {
            if c < count {
                self.context.emit_private_log_unsafe(VALIDITY_DA_TAG_V1, validity_chunk(payload, c));
            }
        }
    }

    /// Burns `amount` of `from`'s public balance for the bridge's exit.
    #[external("public")]
    fn burn_public_for_exit(from: AztecAddress, amount: u128) {
        assert_minter(self.msg_sender(), self.storage.config.read().minter);
        assert(amount != 0, "zero amount");
        self.internal._debit_public(from, amount);
        self.emit(Transfer { from, to: AztecAddress::zero(), amount });
    }

    #[external("public")]
    #[view]
    fn balance_of_public(owner: AztecAddress) -> u128 {
        self.storage.public_balances.at(owner).read()
    }

    /// Proves `label` against a live root of the registry's record at the anchor, then spends `amount` of
    /// `owner`'s `label` notes, returning the change; returns that root.
    #[internal("private")]
    fn _checked_debit(owner: AztecAddress, amount: u128, label: Field, path: LabelPath) -> Field {
        assert(amount != 0, "zero amount");
        // First, so a failing check stops before the change's delivery asks the node for the owner's tags.
        let root = check_label(self.context, self.storage.config.read().registry, label, path);
        self.storage.private_balances.at(owner).sub(label, amount);
        root
    }

    /// `_checked_debit` for two parts, both labels proved against one root read at the anchor; returns that
    /// root. `spare` is as `sub_pair`'s.
    #[internal("private")]
    fn _checked_debit_pair(owner: AztecAddress, parts: [LabelPart; 2], spare: u32) -> Field {
        assert(parts[0].amount != 0, "zero amount");
        assert(parts[1].amount != 0, "zero amount");
        let labels = [parts[0].label, parts[1].label];
        let registry = self.storage.config.read().registry;
        let root = check_labels(self.context, registry, labels, [parts[0].path, parts[1].path]);
        self.storage.private_balances.at(owner).sub_pair(labels, [parts[0].amount, parts[1].amount], spare);
        root
    }

    /// The unshield check's public half: the root the private step proved against is still one of the
    /// registry's two live roots.
    #[internal("public")]
    fn _assert_root_live(anchored_root: Field) {
        assert_live(self.context, self.storage.config.read().registry, anchored_root);
    }

    #[internal("public")]
    fn _credit_public(to: AztecAddress, amount: u128) {
        let balance = self.storage.public_balances.at(to);
        balance.write(balance.read() + amount);
    }

    #[internal("public")]
    fn _debit_public(from: AztecAddress, amount: u128) {
        let balance = self.storage.public_balances.at(from);
        let current = balance.read();
        assert(current >= amount, "Balance too low");
        balance.write(current - amount);
    }

    #[external("public")]
    #[view]
    fn name() -> FieldCompressedString {
        self.storage.name.read()
    }

    #[external("public")]
    #[view]
    fn symbol() -> FieldCompressedString {
        self.storage.symbol.read()
    }

    #[external("public")]
    #[view]
    fn decimals() -> u8 {
        self.storage.decimals.read()
    }

    /// The label of the request whose payment names `eph_x`, as `intake` derives it: from the ECDH between its
    /// address secret and `E`, which its PXE computes without revealing the secret. Fails unless the PXE holds
    /// `intake`'s keys, and for an `eph_x` that is no curve point's x.
    #[external("utility")]
    unconstrained fn request_label_of(intake: AztecAddress, eph_x: Field) -> Field {
        let eph_pk = point_from_x_coord_and_sign(eph_x, true);
        assert(eph_pk.is_some(), "invalid ephemeral key");
        let shared = get_shared_secret(intake, eph_pk.unwrap(), self.address);
        assert(shared.is_some(), "no keys for the intake");
        request_label(self.address, request_secret(shared.unwrap()))
    }

    /// Every private note of `owner`, all labels.
    #[external("utility")]
    unconstrained fn balance_of_private(owner: AztecAddress) -> u128 {
        self.storage.private_balances.at(owner).balance_of()
    }

    /// `(label, balance)` per distinct label of `owner`, from the `start`-th label.
    // No parameter of an external function may be named `offset`: aztec-nr's generated call stubs
    // keep a local of that name and would serialize it in place of the argument.
    #[external("utility")]
    unconstrained fn private_balances_by_label(
        owner: AztecAddress,
        start: u32,
    ) -> BoundedVec<(Field, u128), LABELS_PER_PAGE> {
        self.storage.private_balances.at(owner).labels(start)
    }

    /// The values of `owner`'s `label` notes, largest first, from the `start`-th.
    #[external("utility")]
    unconstrained fn private_notes_by_label(
        owner: AztecAddress,
        label: Field,
        start: u32,
    ) -> BoundedVec<u128, VALUES_PER_PAGE> {
        self.storage.private_balances.at(owner).values_of(label, start)
    }

    /// Every public note of `owner`, all labels.
    #[external("utility")]
    unconstrained fn balance_of_public_notes(owner: AztecAddress) -> u128 {
        self.storage.public_notes.at(owner).balance_of()
    }

    /// `(label, balance)` per distinct label of `owner`'s public notes, from the `start`-th label.
    #[external("utility")]
    unconstrained fn public_note_balances_by_label(
        owner: AztecAddress,
        start: u32,
    ) -> BoundedVec<(Field, u128), LABELS_PER_PAGE> {
        self.storage.public_notes.at(owner).labels(start)
    }

    /// The values of `owner`'s `label` public notes, largest first, from the `start`-th.
    #[external("utility")]
    unconstrained fn public_notes_by_label(
        owner: AztecAddress,
        label: Field,
        start: u32,
    ) -> BoundedVec<u128, VALUES_PER_PAGE> {
        self.storage.public_notes.at(owner).values_of(label, start)
    }

    /// Pins this PXE's discovery of the token's protected outputs to S1s of the link with hash `link_hash` (high and
    /// low 128 bits), signed by a key `tee_registry` registered with `tee_l2_recipient`. Written once: a second write
    /// of the same pin holds, any other fails, and nothing unpins. Fails once discovery has handled an output without
    /// a pin, since that output was stored unchecked; a utility call syncs the token for each scope it is given first,
    /// so the wallet calls this with no scopes, before anything else syncs the token.
    #[external("utility")]
    unconstrained fn store_discovery_pin(tee_registry: EthAddress, tee_l2_recipient: AztecAddress, link_hash: [Field; 2]) {
        assert(
            ((link_hash[0] as u128) as Field == link_hash[0]) & ((link_hash[1] as u128) as Field == link_hash[1]),
            "discovery pin link hash half out of range",
        );
        let pin = DiscoveryPin { tee_registry, tee_l2_recipient, link_hash };
        let stored = load_discovery_pin(self.address);
        if stored.is_some() {
            assert(stored.unwrap() == pin, "discovery pin differs");
        } else {
            assert(!unpinned_discovery_ran(self.address), "token synced before discovery pin");
            write_discovery_pin(self.address, pin);
        }
    }

    /// The pin `store_discovery_pin` wrote, if any.
    #[external("utility")]
    unconstrained fn discovery_pin() -> Option<DiscoveryPin> {
        load_discovery_pin(self.address)
    }

    // ── Discovery ─────────────────────────────────────────────────────────────────────────
    // Sync's compute functions for standard and partial note messages. Defining all three replaces the ones `#[aztec]`
    // generates for every note type, which would store a `LabelledNote` in any slot a message names.

    #[contract_library_method]
    pub(crate) unconstrained fn _compute_note_hash(
        packed_note: BoundedVec<Field, MAX_NOTE_PACKED_LEN>,
        owner: AztecAddress,
        storage_slot: Field,
        note_type_id: Field,
        contract_address: AztecAddress,
        randomness: Field,
    ) -> Option<Field> {
        public_note_hash(packed_note, owner, storage_slot, note_type_id, contract_address, randomness)
    }

    #[contract_library_method]
    pub(crate) unconstrained fn _compute_note_nullifier(
        unique_note_hash: Field,
        packed_note: BoundedVec<Field, MAX_NOTE_PACKED_LEN>,
        owner: AztecAddress,
        storage_slot: Field,
        note_type_id: Field,
        contract_address: AztecAddress,
        randomness: Field,
    ) -> Option<Field> {
        public_note_nullifier(
            unique_note_hash,
            packed_note,
            owner,
            storage_slot,
            note_type_id,
            contract_address,
            randomness,
        )
    }

    #[contract_library_method]
    #[allow(dead_code)]
    unconstrained fn _compute_note_hash_and_nullifier(
        packed_note: BoundedVec<Field, MAX_NOTE_PACKED_LEN>,
        owner: AztecAddress,
        storage_slot: Field,
        note_type_id: Field,
        contract_address: AztecAddress,
        randomness: Field,
        note_nonce: Field,
    ) -> Option<NoteHashAndNullifier> {
        _compute_note_hash(packed_note, owner, storage_slot, note_type_id, contract_address, randomness).map(|note_hash| {
            let unique = compute_unique_note_hash(note_nonce, compute_siloed_note_hash(contract_address, note_hash));
            let inner_nullifier = _compute_note_nullifier(
                unique,
                packed_note,
                owner,
                storage_slot,
                note_type_id,
                contract_address,
                randomness,
            );
            NoteHashAndNullifier { note_hash, inner_nullifier }
        })
    }

    // ── Preconditions ──────────────────────────────────────────────────────────────────────

    #[contract_library_method]
    fn assert_minter(caller: AztecAddress, minter: AztecAddress) {
        assert(caller == minter, "caller is not minter");
    }

    // A note or announcement to an off-curve address is encrypted to a random key: nobody could read,
    // spend or exit it.
    #[contract_library_method]
    fn assert_deliverable(to: AztecAddress) {
        assert(to.is_valid(), "invalid recipient");
    }

    // For a private call whose effects must revert with a public step it enqueues; each caller says why.
    #[contract_library_method]
    fn assert_revertible(context: &mut PrivateContext) {
        assert(context.in_revertible_phase(), "setup phase");
    }
}
