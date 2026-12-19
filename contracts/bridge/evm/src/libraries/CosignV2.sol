// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @title CosignV2
/// @notice The exit co-signature: what a registered enclave key signs before a portal pays an exit. The TS
/// package bridge-spec is the reference; `test/CosignV2.t.sol` checks this library against its vectors.
library CosignV2 {
    /// `pp.bridge.cosign.exit.v2` read as a big-endian integer, like `BridgeMessageV1`'s tags.
    bytes32 internal constant COSIGN_EXIT_V2 = 0x000000000000000070702e6272696467652e636f7369676e2e657869742e7632;

    /// @param checkpointNumber a proven checkpoint other than 0; the enclave proved the exit's transaction
    /// is in its archive.
    /// @param exitId `sha256(abi.encode(bytes32 l2TxHash, uint256 indexInTx))`, which the enclave derives from
    /// the L2 transaction it verified; L1 never recomputes it, it only requires the signature to bind it.
    /// @param signature 65 bytes `r ‖ s ‖ v` over `digest`, low `s`.
    struct Cosign {
        uint256 checkpointNumber;
        bytes32 exitId;
        bytes signature;
    }

    /// @dev The full sha256, not a field: L1 alone verifies it. One exitId pays at most once, which the
    /// portal's write-once `exitPaid` enforces; it is unique because L2 transaction hashes are. The digest
    /// names no Outbox leaf, so a signature is valid at whichever leaf carries its message, and copies of
    /// that message at other leaves share its exitId and so its single payment.
    function digest(address teeRegistry, bytes32 archiveRoot, bytes32 messageHash, bytes32 exitId)
        internal
        pure
        returns (bytes32)
    {
        return sha256(abi.encode(COSIGN_EXIT_V2, teeRegistry, archiveRoot, messageHash, exitId));
    }
}
