pub mod balance_set;
mod discovery;
pub mod note;
pub mod outputs;
pub mod parts;
mod test;
pub mod validity;

use aztec::macros::aztec;

/// A token whose every note is private and carries a deposit label. Value enters `private_balances` only through the
/// bridge's mint (a pool label) and leaves only through the bridge's burns; it has no public balance. The bridge's
/// ragequit burn reads no registry, so a holder can always leave with the notes its wallet can find. Discovery reads the link it takes protected
/// outputs under from the minter's storage, at a `TokenBridgeHub`'s slots, so a token whose minter holds no link there,
/// as any minter but a hub, fails every sync that meets a protected output. The leading `::` names the crate, which the
/// imported `aztec` macro shadows.
#[aztec(::aztec::macros::AztecConfig::new().custom_message_handler(crate::discovery::handle_message))]
pub contract LabelledToken {
    use crate::{
        balance_set::{LabelledBalanceSet, LABELS_PER_PAGE, MAX_LABELS, VALUES_PER_PAGE},
        parts::LabelPart,
        validity::publish_validity,
    };
    use asp_registry::{label_check::{assert_live, check_label, check_labels, LabelPath}, update_lock::lock_class_updates};
    use aztec::{
        context::PrivateContext,
        macros::{functions::{external, initializer, internal, only_self, view}, storage::storage},
        messages::{discovery::NoteHashAndNullifier, logs::note::MAX_NOTE_PACKED_LEN},
        protocol::{address::AztecAddress, traits::{Deserialize, Packable, Serialize}},
        state_vars::{Owned, PublicImmutable},
    };
    use compressed_string::FieldCompressedString;

    /// Read together in private, so one immutable holds both. `registry` is zero in a generation that
    /// has no checked spends.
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

    /// Burns `amount` of `from`'s `label` notes for the bridge's screened exit: `path` proves the label at
    /// the anchor, and the public step requires the anchored root to still be live. The change keeps the
    /// label; nothing public names `from`.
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

    /// Publishes the S1 the client left in capsule `VALIDITY_PAYLOAD_CAPSULE`, laid out as `validityLogsV1`: a header
    /// and the payload's chunks, all from this one call. Any account may publish one; readers check its signature. A
    /// transaction carries at most one: decoders refuse a second header under the tag.
    ///
    /// The S1's anchor must be a block of this transaction's own chain: the header at the number in
    /// `VALIDITY_ANCHOR_CAPSULE`, this transaction's anchor or a block its archive holds, must hash to the payload's
    /// `anchorBlockHash`. A transaction proven on a branch that dropped the S1's anchor therefore cannot be built, and
    /// no output is minted under an S1 that no canonical archive can confirm. A screened S1's transaction expires
    /// `SPEND_WINDOW` after that anchor's time, so none lands where a later spend of its outputs would refuse it.
    #[external("private")]
    fn emit_validity() {
        publish_validity(self.context, self.address);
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

    /// A checked burn's public half: the root the private step proved against is still one of the
    /// registry's two live roots.
    #[internal("public")]
    fn _assert_root_live(anchored_root: Field) {
        assert_live(self.context, self.storage.config.read().registry, anchored_root);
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

    // ── Discovery ─────────────────────────────────────────────────────────────────────────
    // Sync's compute functions for standard and partial note messages. A note enters only through the output handler,
    // under the link's checks, so all three store nothing. They must stay defined: `#[aztec]` generates the standard
    // ones unless `_compute_note_hash_and_nullifier` exists, and those would store a `LabelledNote` in any slot a
    // standard message names, around the S1 check.

    #[contract_library_method]
    pub(crate) unconstrained fn _compute_note_hash(
        _packed_note: BoundedVec<Field, MAX_NOTE_PACKED_LEN>,
        _owner: AztecAddress,
        _storage_slot: Field,
        _note_type_id: Field,
        _contract_address: AztecAddress,
        _randomness: Field,
    ) -> Option<Field> {
        Option::none()
    }

    #[contract_library_method]
    pub(crate) unconstrained fn _compute_note_nullifier(
        _unique_note_hash: Field,
        _packed_note: BoundedVec<Field, MAX_NOTE_PACKED_LEN>,
        _owner: AztecAddress,
        _storage_slot: Field,
        _note_type_id: Field,
        _contract_address: AztecAddress,
        _randomness: Field,
    ) -> Option<Field> {
        Option::none()
    }

    #[contract_library_method]
    #[allow(dead_code)]
    unconstrained fn _compute_note_hash_and_nullifier(
        _packed_note: BoundedVec<Field, MAX_NOTE_PACKED_LEN>,
        _owner: AztecAddress,
        _storage_slot: Field,
        _note_type_id: Field,
        _contract_address: AztecAddress,
        _randomness: Field,
        _note_nonce: Field,
    ) -> Option<NoteHashAndNullifier> {
        Option::none()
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
