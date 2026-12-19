// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";

import {ProcessorPortalImpl} from "../../src/ProcessorPortalImpl.sol";
import {BridgeMessageV1} from "../../src/libraries/BridgeMessageV1.sol";
import {CosignV2} from "../../src/libraries/CosignV2.sol";

/// Signs exits the way the enclave does, over the message the portal itself rebuilds. The portal's
/// constants are read once by `_bindCosigner` and the preimages encoded without their range checks, so
/// a refusal test can sign the very inputs the portal refuses. Signing calls the sha256 precompile,
/// which consumes a pending `vm.expectRevert`: sign first, or arm the revert to fire after signing.
/// A builder that is given no exit id draws a fresh one, so every exit a test builds is a distinct L2
/// exit unless the test names the id it repeats.
abstract contract Cosigner is Test {
    uint256 internal constant ENCLAVE_KEY = 0xE7C1A7E;

    struct Binding {
        bytes32 hub;
        uint256 version;
        address teeRegistry;
        bytes32 archive1;
    }

    Binding internal cosigning;
    uint256 private l2Txs;

    function _bindCosigner(ProcessorPortalImpl on) internal {
        cosigning = Binding(on.L2_HUB(), on.ROLLUP_VERSION(), address(on.TEE_REGISTRY()), on.ROLLUP().archiveAt(1));
    }

    /// The id the enclave derives for the `indexInTx`-th exit of the L2 transaction `l2TxHash`.
    function _exitId(bytes32 l2TxHash, uint256 indexInTx) internal pure returns (bytes32) {
        return sha256(abi.encode(l2TxHash, indexInTx));
    }

    /// The first exit of an L2 transaction no earlier call named.
    function _freshExitId() internal returns (bytes32) {
        return _exitId(keccak256(abi.encode("l2 tx", ++l2Txs)), 0);
    }

    function _exitPreimage(address payee, uint256 amount) internal pure returns (bytes memory) {
        return abi.encode(BridgeMessageV1.PP_BRIDGE_OUT_V1, payee, amount);
    }

    function _ragequitPreimage(address payee, uint256 amount, uint256 label) internal pure returns (bytes memory) {
        return abi.encode(BridgeMessageV1.PP_BRIDGE_RAGEQUIT_V1, payee, amount, label);
    }

    /// `key`'s co-signature for `on` consuming `preimage` as exit `exitId`, against `archiveRoot` as
    /// checkpoint `checkpoint`.
    function _cosign(
        uint256 key,
        address on,
        bytes memory preimage,
        bytes32 exitId,
        uint256 checkpoint,
        bytes32 archiveRoot
    ) internal view returns (CosignV2.Cosign memory) {
        DataStructures.L2ToL1Msg memory message = DataStructures.L2ToL1Msg({
            sender: DataStructures.L2Actor(cosigning.hub, cosigning.version),
            recipient: DataStructures.L1Actor(on, block.chainid),
            content: Hash.sha256ToField(preimage)
        });
        bytes32 digest = CosignV2.digest(cosigning.teeRegistry, archiveRoot, Hash.sha256ToField(message), exitId);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return CosignV2.Cosign(checkpoint, exitId, abi.encodePacked(r, s, v));
    }

    function _exitCosign(address on, address payee, uint256 amount, bytes32 exitId)
        internal
        view
        returns (CosignV2.Cosign memory)
    {
        return _cosign(ENCLAVE_KEY, on, _exitPreimage(payee, amount), exitId, 1, cosigning.archive1);
    }

    function _ragequitCosign(address on, address payee, uint256 amount, uint256 label, bytes32 exitId)
        internal
        view
        returns (CosignV2.Cosign memory)
    {
        return _cosign(ENCLAVE_KEY, on, _ragequitPreimage(payee, amount, label), exitId, 1, cosigning.archive1);
    }

    function _exitCosign(address on, address payee, uint256 amount) internal returns (CosignV2.Cosign memory) {
        return _exitCosign(on, payee, amount, _freshExitId());
    }

    function _ragequitCosign(address on, address payee, uint256 amount, uint256 label)
        internal
        returns (CosignV2.Cosign memory)
    {
        return _ragequitCosign(on, payee, amount, label, _freshExitId());
    }
}
