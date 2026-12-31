mod test;

// One hub serves every bridged ERC-20. An L1 PortalFactory creates a storage-less portal clone per
// token and sends a `register` message (the FACTORY is the L1 sender; the portal address travels in
// the content) that this contract consumes to learn the token's portal and to create the L2 token
// itself: the LabelledToken instance is derived in-circuit from the attested words with this hub as
// deployer and minter, so no party can pair a foreign portal or token with a real one.

use aztec::macros::aztec;

#[aztec]
pub contract TokenBridgeHub {
    use aztec::{
        hash::hash_args,
        macros::{
            events::event,
            functions::{
                external, initialization_utils::compute_initialization_hash, initializer, internal,
                only_self, view,
            },
            storage::storage,
        },
        protocol::{
            address::{AztecAddress, EthAddress}, contract_class_id::ContractClassId,
            contract_instance::ContractInstance, public_keys::PublicKeys, traits::ToField,
        },
        publish_contract_instance::publish_contract_instance_for_public_execution,
        state_vars::{Map, PublicImmutable},
    };
    use asp_registry::update_lock::lock_class_updates;
    use bridge_message::{bridge_content_v1, exit_content_v1, ragequit_content_v1};
    use claim_secret_lib::derive_claim_secret;
    use compressed_string::FieldCompressedString;
    use labelled_token::LabelledToken;
    use labelled_token::parts::LabelPart;
    use pp_hash::{hash_2, LabelPath};
    use register_hash_lib::{get_register_content_hash, REGISTER_SECRET};

    // The public half of a ragequit: enough to settle it on Ethereum from chain data alone. It names
    // no Aztec account; the burn that backs it stays private.
    #[event]
    pub struct RagequitTicket {
        token: AztecAddress,
        payee: EthAddress,
        amount: u128,
        label: Field,
    }

    // The payee and amount of an `exit_content_v1` exit (`exit_public` or `exit_private`), and the
    // token whose portal receives it, so the exit settles on Ethereum from chain data alone.
    #[event]
    pub struct PublicExitTicket {
        token: AztecAddress,
        payee: EthAddress,
        amount: u128,
    }

    /// 2^160. `EthAddress`'s derived `Deserialize` takes any field.
    global L1_ADDRESS_LIMIT: Field = 0x10000000000000000000000000000000000000000;

    #[storage]
    struct Storage<Context> {
        l1_factory: PublicImmutable<EthAddress, Context>,
        token_class_id: PublicImmutable<ContractClassId, Context>,
        // Passed to every token this hub creates; part of each token's address.
        registry: PublicImmutable<AztecAddress, Context>,
        portal_of: Map<AztecAddress, PublicImmutable<EthAddress, Context>, Context>,
        token_of: Map<EthAddress, PublicImmutable<AztecAddress, Context>, Context>,
        // The L1 registry of the signer keys whose S1s a token's discovery takes, and the L2 recipient of its
        // registrations; both zero for a hub whose tokens' discovery takes every output unchecked. Each token's
        // discovery reads them, and `portal_of`, at `pp_hash::link`'s slots.
        tee_registry: PublicImmutable<EthAddress, Context>,
        tee_l2_recipient: PublicImmutable<AztecAddress, Context>,
    }

    /// `tee_registry` and `tee_l2_recipient` are both set or both zero. The registry is an L1 address, the recipient a
    /// field element, as `linkHashV1` and the L1 registry take them.
    #[external("public")]
    #[initializer]
    fn constructor(
        token_class_id: ContractClassId,
        l1_factory: EthAddress,
        registry: AztecAddress,
        tee_registry: EthAddress,
        tee_l2_recipient: AztecAddress,
    ) {
        assert(tee_registry.to_field().lt(L1_ADDRESS_LIMIT), "tee registry is not an L1 address");
        assert(tee_registry.is_zero() == tee_l2_recipient.is_zero(), "tee registry and recipient are not both set");
        self.storage.token_class_id.initialize(token_class_id);
        self.storage.l1_factory.initialize(l1_factory);
        self.storage.registry.initialize(registry);
        self.storage.tee_registry.initialize(tee_registry);
        self.storage.tee_l2_recipient.initialize(tee_l2_recipient);
        lock_class_updates(self.context);
    }

    // ── Registration ───────────────────────────────────────────────────────────────────────

    // Publishes the derived token instance, then binds it. Only this hub can publish an instance
    // whose deployer is this hub.
    #[external("private")]
    fn register_token(
        erc20: EthAddress,
        portal: EthAddress,
        name_word: Field,
        symbol_word: Field,
        decimals: u8,
        register_leaf_index: Field,
    ) {
        self.internal._bind(erc20, portal, name_word, symbol_word, decimals, register_leaf_index);
    }

    // The register message is consumed BEFORE anything is published or enqueued, so a wrong-metadata
    // or already-consumed attempt fails with no side effects: a stranded publish nullifier would make
    // that token unregisterable forever (the registry emits the address as a nullifier).
    #[internal("private")]
    fn _bind(
        erc20: EthAddress,
        portal: EthAddress,
        name_word: Field,
        symbol_word: Field,
        decimals: u8,
        register_leaf_index: Field,
    ) {
        let l1_factory = self.storage.l1_factory.read();
        let content = get_register_content_hash(erc20, portal, name_word, symbol_word, decimals);
        self.context.consume_l1_to_l2_message(content, [REGISTER_SECRET], l1_factory, register_leaf_index);

        let name = word_to_str(name_word);
        let symbol = word_to_str(symbol_word);
        let hub = self.context.this_address();
        let registry = self.storage.registry.read();
        let token = derive_token(
            hub,
            self.storage.token_class_id.read(),
            erc20,
            name,
            symbol,
            decimals,
            registry,
        );

        publish_contract_instance_for_public_execution(self.context, token);
        self.enqueue(LabelledToken::at(token).constructor(name, symbol, decimals, hub, registry));
        self.enqueue_self._register(erc20, portal, token);
    }

    // First registration wins: both PublicImmutables refuse a second initialize, so a second
    // factory-authored leaf for the same ERC-20 (a hypothetical — createPortal is idempotent) cannot
    // re-point an existing token.
    #[external("public")]
    #[only_self]
    fn _register(erc20: EthAddress, portal: EthAddress, token: AztecAddress) {
        self.storage.portal_of.at(token).initialize(portal);
        self.storage.token_of.at(erc20).initialize(token);
    }

    // ── Claim ──────────────────────────────────────────────────────────────────────────────

    // The commitment and the secret are rebuilt with the caller as recipient, so only the bound
    // account can claim and the note keeps the label inside the pool's change commitment.
    // INVARIANT: the only consumer of a bridge message; `check-sole-consumer.sh` pins this dataflow. The token
    // delivers the mint under the recipient's own secret, so the recipient must stay the caller.
    #[external("private")]
    fn claim_from_pool(
        token: AztecAddress,
        amount: u128,
        nullifier: Field,
        change_precommitment: Field,
        label: Field,
        claim_salt: Field,
        message_leaf_index: Field,
    ) {
        let recipient = self.msg_sender();
        assert(label != 0, "claim label is zero");
        let portal = self.storage.portal_of.at(token).read();
        let commitment = hash_2([change_precommitment, label]);
        let secret = derive_claim_secret(claim_salt, recipient);
        let content = bridge_content_v1(nullifier, commitment, amount);
        self.context.consume_l1_to_l2_message(content, [secret], portal, message_leaf_index);
        self.call(LabelledToken::at(token).mint_from_bridge(recipient, amount, label));
    }

    // ── Ragequit ───────────────────────────────────────────────────────────────────────────

    // Every refusal comes before the burn, and the burn, the message and the ticket share one
    // revert phase: all three land or none does.
    #[external("private")]
    fn ragequit(token: AztecAddress, payee: EthAddress, amount: u128, label: Field) {
        let from = self.msg_sender();
        let portal = self.storage.portal_of.at(token).read();
        assert_payee_not_portal(payee, portal);
        let content = ragequit_content_v1(payee, amount, label);
        self.call(LabelledToken::at(token).burn_for_exit(from, amount, label));
        self.context.message_portal(portal, content);
        self.enqueue_self._ragequit_ticket(token, payee, amount, label);
    }

    #[external("public")]
    #[only_self]
    fn _ragequit_ticket(token: AztecAddress, payee: EthAddress, amount: u128, label: Field) {
        self.emit(RagequitTicket { token, payee, amount, label });
    }

    // ── Public exit ────────────────────────────────────────────────────────────────────────

    // The hub's refusals come before the burn, so a refused exit names its own cause, not the token's.
    #[external("public")]
    fn exit_public(token: AztecAddress, payee: EthAddress, amount: u128) {
        let portal = self.storage.portal_of.at(token).read();
        assert_payee_not_portal(payee, portal);
        let content = exit_content_v1(payee, amount);
        self.call(LabelledToken::at(token).burn_public_for_exit(self.msg_sender(), amount));
        self.context.message_portal(portal, content);
        self.emit(PublicExitTicket { token, payee, amount });
    }

    // ── Private exit ───────────────────────────────────────────────────────────────────────

    // The screened exit without a public balance: the token's checked burn applies `unshield`'s
    // registry rules, and the public steps run as the token and this hub, so none names the holder.
    // The hub's input checks come before the burn. The registry checks fail the whole proof, or, at
    // inclusion, revert the burn, the message and the ticket, which share one revert phase.
    #[external("private")]
    fn exit_private(token: AztecAddress, payee: EthAddress, amount: u128, label: Field, path: LabelPath) {
        let from = self.msg_sender();
        let portal = self.storage.portal_of.at(token).read();
        assert_payee_not_portal(payee, portal);
        let content = exit_content_v1(payee, amount);
        self.call(LabelledToken::at(token).burn_checked_for_exit(from, amount, label, path));
        self.context.message_portal(portal, content);
        self.enqueue_self._exit_ticket(token, payee, amount);
    }

    /// `exit_private` for two of the caller's labels: the token burns both under one root read, and one
    /// message and one ticket carry their sum, so no public call names either part (the transaction's note
    /// counts remain public).
    #[external("private")]
    fn exit_private_pair(token: AztecAddress, payee: EthAddress, parts: [LabelPart; 2]) {
        let from = self.msg_sender();
        let portal = self.storage.portal_of.at(token).read();
        // The portal refuses to pay itself (`PayeeIsPortal`), so this exit would burn and never settle.
        assert(payee != portal, "exit payee is the portal");
        let amount = parts[0].amount + parts[1].amount;
        let content = exit_content_v1(payee, amount);
        self.call(LabelledToken::at(token).burn_checked_pair(from, parts));
        self.context.message_portal(portal, content);
        self.enqueue_self._exit_ticket(token, payee, amount);
    }

    #[external("public")]
    #[only_self]
    fn _exit_ticket(token: AztecAddress, payee: EthAddress, amount: u128) {
        self.emit(PublicExitTicket { token, payee, amount });
    }

    // ── Discovery ──────────────────────────────────────────────────────────────────────────

    // Zero when unregistered — discovery must not revert. The claim and both exits use the
    // hard-reverting read.
    #[external("public")]
    #[view]
    fn token_for(erc20: EthAddress) -> AztecAddress {
        let slot = self.storage.token_of.at(erc20);
        if slot.is_initialized() {
            slot.read()
        } else {
            AztecAddress::zero()
        }
    }

    #[external("public")]
    #[view]
    fn portal_for(token: AztecAddress) -> EthAddress {
        let slot = self.storage.portal_of.at(token);
        if slot.is_initialized() {
            slot.read()
        } else {
            EthAddress::zero()
        }
    }

    // ── Library ────────────────────────────────────────────────────────────────────────────

    // The portal refuses to pay itself (`PayeeIsPortal`), so an exit to it would burn and never settle.
    #[contract_library_method]
    fn assert_payee_not_portal(payee: EthAddress, portal: EthAddress) {
        assert(payee != portal, "exit payee is the portal");
    }

    // The L1 word is the only datum shared by event, message, manifest and journal. `to_bytes` is a
    // 31-limb decomposition, so a word wider than 31 bytes cannot reach the constructor hash at all.
    #[contract_library_method]
    pub fn word_to_str(word: Field) -> str<31> {
        FieldCompressedString::from_field(word).to_bytes().as_str_unchecked()
    }

    // The token address is a pure function of (hub, class, erc20, attested metadata, registry).
    // Derived from the typed, re-serialized constructor args — never from a caller-supplied args hash.
    #[contract_library_method]
    pub fn derive_token(
        hub: AztecAddress,
        token_class_id: ContractClassId,
        erc20: EthAddress,
        name: str<31>,
        symbol: str<31>,
        decimals: u8,
        registry: AztecAddress,
    ) -> AztecAddress {
        let call = LabelledToken::interface().constructor(name, symbol, decimals, hub, registry);
        let initialization_hash = compute_initialization_hash(call.selector, hash_args(call.args));
        ContractInstance {
            salt: erc20.to_field(),
            deployer: hub,
            original_contract_class_id: token_class_id,
            initialization_hash,
            immutables_hash: 0,
            public_keys: PublicKeys::default(),
        }
            .to_address()
    }
}
