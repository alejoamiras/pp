use aztec::macros::aztec;

/// The bridge hub's stand-in in the token's tests: it is the token's minter, and it burns for its own
/// caller, as the hub does. Tests that call the token directly as the minter would pass in the TXE's
/// shared key store where the network would reject them. It holds the hub's link values where the hub
/// holds them, so the token's discovery reads it as a hub, and a test can rewrite them.
#[aztec]
pub contract BridgeStub {
    use aztec::{
        macros::{events::event, functions::external},
        messages::delivery::MessageDelivery,
        protocol::{
            abis::function_selector::FunctionSelector,
            address::{AztecAddress, EthAddress},
            storage::map::derive_storage_slot_in_map,
            traits::{Serialize, ToField},
        },
        utils::WithHash,
    };
    use pp_hash::{
        LabelPath,
        link::{HUB_PORTAL_OF_SLOT, HUB_TEE_L2_RECIPIENT_SLOT, HUB_TEE_REGISTRY_SLOT},
        MAX_DEPTH,
    };

    // Raw selectors: the token's tests import this contract, so it cannot import the token. A test in
    // `@pp/labelled-token` pins each signature to the token's ABI.
    global MINT_FROM_BRIDGE: FunctionSelector =
        comptime { FunctionSelector::from_signature("mint_from_bridge((Field),u128,Field)") };
    global BURN_FOR_EXIT: FunctionSelector =
        comptime { FunctionSelector::from_signature("burn_for_exit((Field),u128,Field)") };
    global EMIT_VALIDITY: FunctionSelector = comptime { FunctionSelector::from_signature("emit_validity()") };
    global BURN_CHECKED_FOR_EXIT: FunctionSelector = comptime {
        FunctionSelector::from_signature("burn_checked_for_exit((Field),u128,Field,(u32,u8,[Field;19]))")
    };
    global BURN_CHECKED_PAIR: FunctionSelector = comptime {
        FunctionSelector::from_signature("burn_checked_pair((Field),[(u128,Field,(u32,u8,[Field;19]));2])")
    };

    #[event]
    struct HandshakeProbe {
        value: Field,
    }

    /// The hub's `tee_registry` and `tee_l2_recipient`, any pair, zero included.
    #[external("public")]
    fn set_tee(tee_registry: EthAddress, tee_l2_recipient: AztecAddress) {
        self.context.storage_write(HUB_TEE_REGISTRY_SLOT, WithHash::new(tee_registry));
        self.context.storage_write(HUB_TEE_L2_RECIPIENT_SLOT, WithHash::new(tee_l2_recipient));
    }

    /// The hub's `portal_of` entry for `token`.
    #[external("public")]
    fn set_portal(token: AztecAddress, portal: EthAddress) {
        self.context.storage_write(derive_storage_slot_in_map(HUB_PORTAL_OF_SLOT, token), WithHash::new(portal));
    }

    #[external("private")]
    fn mint(token: AztecAddress, to: AztecAddress, amount: u128, label: Field) {
        let _ = self.context.call_private_function(
            token,
            MINT_FROM_BRIDGE,
            [to.to_field(), amount as Field, label],
        );
    }

    /// `mint`, then the token's `emit_validity`, in one transaction that also nullifies `nullifier`: an S1 a test
    /// writes can then require a nullifier the transaction holds.
    #[external("private")]
    fn mint_with_validity(token: AztecAddress, to: AztecAddress, amount: u128, label: Field, nullifier: Field) {
        self.context.push_nullifier_unsafe(nullifier);
        let _ = self.context.call_private_function(
            token,
            MINT_FROM_BRIDGE,
            [to.to_field(), amount as Field, label],
        );
        let _ = self.context.call_private_function(token, EMIT_VALIDITY, []);
    }

    /// Two outputs to `to` in one transaction: `mint_with_validity` of `a`, then a mint of `b` its S1 need not list.
    #[external("private")]
    fn mint_two_with_validity(token: AztecAddress, to: AztecAddress, a: u128, b: u128, label: Field, nullifier: Field) {
        self.call(BridgeStub::at(self.address).mint_with_validity(token, to, a, label, nullifier));
        let _ = self.context.call_private_function(token, MINT_FROM_BRIDGE, [to.to_field(), b as Field, label]);
    }

    #[external("private")]
    fn ragequit(token: AztecAddress, amount: u128, label: Field) {
        let from = self.msg_sender();
        let _ = self.context.call_private_function(
            token,
            BURN_FOR_EXIT,
            [from.to_field(), amount as Field, label],
        );
    }

    #[external("private")]
    fn exit_checked(token: AztecAddress, amount: u128, label: Field, path: LabelPath) {
        let from = self.msg_sender();
        let fields = path.serialize();
        let mut args = [0; 5 + MAX_DEPTH];
        args[0] = from.to_field();
        args[1] = amount as Field;
        args[2] = label;
        for i in 0..fields.len() {
            args[3 + i] = fields[i];
        }
        let _ = self.context.call_private_function(token, BURN_CHECKED_FOR_EXIT, args);
    }

    /// `exit_checked` for two of the caller's labels, as the hub's private exit pair burns them. Each
    /// part is laid out as the token's `LabelPart`: amount, label, path.
    #[external("private")]
    fn exit_checked_pair(token: AztecAddress, amounts: [u128; 2], labels: [Field; 2], paths: [LabelPath; 2]) {
        let mut args = [0; 1 + 2 * (4 + MAX_DEPTH)];
        args[0] = self.msg_sender().to_field();
        for p in 0..2 {
            let at = 1 + p * (4 + MAX_DEPTH);
            args[at] = amounts[p] as Field;
            args[at + 1] = labels[p];
            let fields = paths[p].serialize();
            for i in 0..fields.len() {
                args[at + 2 + i] = fields[i];
            }
        }
        let _ = self.context.call_private_function(token, BURN_CHECKED_PAIR, args);
    }

    /// Another app's message to the caller that opens the caller's self-pair handshake as an
    /// interactive one. Handshakes are per (sender, recipient) and shared across apps, so the token's
    /// later constrained deliveries to the caller (a send to itself) reuse it.
    #[external("private")]
    fn probe_interactive_handshake() {
        let me = self.msg_sender();
        let mut mode = MessageDelivery::onchain_constrained();
        self.emit(HandshakeProbe { value: 1 }).deliver_to(me, mode.via_interactive_handshake());
    }
}
