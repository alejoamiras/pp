//! The pin under which this PXE's discovery takes the token's protected outputs: written once by the wallet, before its
//! first sync of the token, and read by the message handler.

use aztec::{oracle::capsules, protocol::{address::AztecAddress, hash::sha256_to_field}};
use pp_hash::validity::DiscoveryPin;

/// Capsule slot, unscoped, of this PXE's `DiscoveryPin` for the token. Only the token's own code writes its capsules,
/// and a transaction's capsules never reach a sync.
pub global DISCOVERY_PIN_CAPSULE: Field = sha256_to_field("PP_LABELLED_TOKEN::DISCOVERY_PIN".as_bytes());

/// Capsule slot, unscoped, set once discovery handles an output message while no pin is stored. Those outputs were
/// stored unchecked, so a pin written after them would not cover every protected note the PXE holds.
pub global UNPINNED_DISCOVERY_CAPSULE: Field = sha256_to_field("PP_LABELLED_TOKEN::UNPINNED_DISCOVERY".as_bytes());

pub unconstrained fn load_discovery_pin(token: AztecAddress) -> Option<DiscoveryPin> {
    capsules::load(token, DISCOVERY_PIN_CAPSULE, AztecAddress::zero())
}

pub unconstrained fn write_discovery_pin(token: AztecAddress, pin: DiscoveryPin) {
    capsules::store(token, DISCOVERY_PIN_CAPSULE, pin, AztecAddress::zero());
}

pub unconstrained fn note_unpinned_discovery(token: AztecAddress) {
    capsules::store(token, UNPINNED_DISCOVERY_CAPSULE, true, AztecAddress::zero());
}

pub unconstrained fn unpinned_discovery_ran(token: AztecAddress) -> bool {
    capsules::load::<bool>(token, UNPINNED_DISCOVERY_CAPSULE, AztecAddress::zero()).is_some()
}
