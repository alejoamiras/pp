//! The class-update lock every pool contract sets in its constructor.

use aztec::{
    context::PublicContext,
    protocol::{
        address::AztecAddress,
        constants::{CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS, DEFAULT_UPDATE_DELAY, UPDATED_CLASS_IDS_SLOT},
        contract_class_id::ContractClassId,
        storage::map::derive_storage_slot_in_map,
    },
    state_vars::{DelayedPublicMutable, StateVariable},
};
use contract_instance_registry_interface::ContractInstanceRegistry;

/// About ten years. Only an instance can schedule its own class update, and none of these contracts has a call
/// that does; the delay bounds when any scheduled update could apply, and clients read it to tell a locked
/// instance from one deployed without the lock.
pub global UPDATE_DELAY: u64 = 315_360_000;

/// Sets the calling contract's update delay to `UPDATE_DELAY`. An instance's first delay change applies at once.
/// Fails with "msg.sender is not deployed" unless the instance was published for public execution, as every
/// hub-registered token is earlier in the transaction that constructs it.
pub unconstrained fn lock_class_updates(context: PublicContext) {
    ContractInstanceRegistry::at(CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS).set_update_delay(UPDATE_DELAY).call(
        context,
    );
}

/// `instance`'s current update delay, read from the protocol registry's storage, so `context` must be the
/// registry's own. `get_update_delay` answers only for its caller.
pub unconstrained fn update_delay_of(context: PublicContext, instance: AztecAddress) -> u64 {
    let updates: DelayedPublicMutable<ContractClassId, DEFAULT_UPDATE_DELAY, PublicContext> =
        StateVariable::new(context, derive_storage_slot_in_map(UPDATED_CLASS_IDS_SLOT as Field, instance));
    updates.get_current_delay()
}
