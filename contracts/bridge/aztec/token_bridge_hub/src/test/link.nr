use crate::test::utils::{PORTAL_A, register_a, setup_linked};
use crate::TokenBridgeHub;
use aztec::protocol::{
    address::{AztecAddress, EthAddress}, hash::poseidon2_hash, storage::map::derive_storage_slot_in_map,
    traits::{Deserialize, FromField, ToField},
};
use pp_hash::link::{HUB_PORTAL_OF_SLOT, HUB_TEE_L2_RECIPIENT_SLOT, HUB_TEE_REGISTRY_SLOT};

global TEE_REGISTRY: EthAddress = EthAddress::from_field(0x7e61);
global TEE_L2_RECIPIENT: AztecAddress = AztecAddress::from_field(0x7e62);

// A token's discovery reads these slots without the hub's layout; this is the only place that ties the two.
#[test]
unconstrained fn link_slots_are_the_hubs() {
    let layout = TokenBridgeHub::storage_layout();
    assert_eq(layout.portal_of.slot, HUB_PORTAL_OF_SLOT);
    assert_eq(layout.tee_registry.slot, HUB_TEE_REGISTRY_SLOT);
    assert_eq(layout.tee_l2_recipient.slot, HUB_TEE_L2_RECIPIENT_SLOT);
}

/// Each value sits at its slot with its hash in the next one, which is what discovery checks a served value against.
#[test]
unconstrained fn a_linked_hub_keeps_its_link_at_the_link_slots() {
    let h = setup_linked(TEE_REGISTRY, TEE_L2_RECIPIENT);
    let token = register_a(h);
    let portal_slot = derive_storage_slot_in_map(HUB_PORTAL_OF_SLOT, token);
    let slots = [HUB_TEE_REGISTRY_SLOT, HUB_TEE_L2_RECIPIENT_SLOT, portal_slot];
    let values = [TEE_REGISTRY.to_field(), TEE_L2_RECIPIENT.to_field(), PORTAL_A.to_field()];
    for i in 0..3 {
        let stored: [Field; 2] = h.env.public_context_at(h.hub, |context| context.storage_read(slots[i]));
        assert_eq(stored, [values[i], poseidon2_hash([values[i]])]);
    }
}

#[test(should_fail_with = "tee registry and recipient are not both set")]
unconstrained fn constructor_refuses_a_tee_registry_without_its_recipient() {
    let _ = setup_linked(TEE_REGISTRY, AztecAddress::zero());
}

#[test(should_fail_with = "tee registry and recipient are not both set")]
unconstrained fn constructor_refuses_a_tee_recipient_without_its_registry() {
    let _ = setup_linked(EthAddress::zero(), TEE_L2_RECIPIENT);
}

// `linkHashV1` and the L1 registry take a 20-byte address; a wider one would make a link no S1 carries.
#[test(should_fail_with = "tee registry is not an L1 address")]
unconstrained fn constructor_refuses_a_tee_registry_past_160_bits() {
    let _ = setup_linked(EthAddress::deserialize([2.pow_32(160)]), TEE_L2_RECIPIENT);
}
