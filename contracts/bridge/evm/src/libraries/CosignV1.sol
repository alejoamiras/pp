// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @title CosignV1
/// @notice The exit co-signature: what a registered enclave key signs before a portal pays an exit. The TS
/// package bridge-spec is the reference; `test/CosignV1.t.sol` checks this library against its vectors.
library CosignV1 {
    /// `pp.bridge.cosign.exit.v1` read as a big-endian integer, like every v1 tag.
    bytes32 internal constant COSIGN_EXIT_V1 = 0x000000000000000070702e6272696467652e636f7369676e2e657869742e7631;

    /// @param checkpointNumber a proven checkpoint other than 0; the enclave proved the exit's transaction
    /// is in its archive.
    /// @param signature 65 bytes `r ‖ s ‖ v` over `digest`, low `s`.
    struct Cosign {
        uint256 checkpointNumber;
        bytes signature;
    }

    /// @dev The full sha256, not a field: L1 alone verifies it. `leafId` is the id the Outbox nullifies, so
    /// one signature pays at most one exit and never an identical message at another leaf.
    function digest(address teeRegistry, bytes32 archiveRoot, bytes32 messageHash, uint256 epoch, uint256 leafId)
        internal
        pure
        returns (bytes32)
    {
        return sha256(abi.encode(COSIGN_EXIT_V1, teeRegistry, archiveRoot, messageHash, epoch, leafId));
    }
}
