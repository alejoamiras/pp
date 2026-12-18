// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";

import {ProcessorPortalImpl} from "../../src/ProcessorPortalImpl.sol";
import {BridgeMessageV1} from "../../src/libraries/BridgeMessageV1.sol";
import {CosignV1} from "../../src/libraries/CosignV1.sol";

/// Signs exits the way the enclave does, over the message the portal itself rebuilds. The portal's
/// constants are read once by `_bindCosigner` and the preimages encoded without their range checks, so
/// a refusal test can sign the very inputs the portal refuses. Signing calls the sha256 precompile,
/// which consumes a pending `vm.expectRevert`: sign first, or arm the revert to fire after signing.
abstract contract Cosigner is Test {
    uint256 internal constant ENCLAVE_KEY = 0xE7C1A7E;

    struct Binding {
        bytes32 hub;
        uint256 version;
        address teeRegistry;
        bytes32 archive1;
    }

    Binding internal cosigning;

    function _bindCosigner(ProcessorPortalImpl on) internal {
        cosigning = Binding(on.L2_HUB(), on.ROLLUP_VERSION(), address(on.TEE_REGISTRY()), on.ROLLUP().archiveAt(1));
    }

    function _exitPreimage(address payee, uint256 amount) internal pure returns (bytes memory) {
        return abi.encode(BridgeMessageV1.PP_BRIDGE_OUT_V1, payee, amount);
    }

    function _ragequitPreimage(address payee, uint256 amount, uint256 label) internal pure returns (bytes memory) {
        return abi.encode(BridgeMessageV1.PP_BRIDGE_RAGEQUIT_V1, payee, amount, label);
    }

    /// `key`'s co-signature for `on` consuming `preimage` at (`epoch`, `leafIndex`, `pathLength`),
    /// against `archiveRoot` as checkpoint `checkpoint`.
    function _cosign(
        uint256 key,
        address on,
        bytes memory preimage,
        Epoch epoch,
        uint256 leafIndex,
        uint256 pathLength,
        uint256 checkpoint,
        bytes32 archiveRoot
    ) internal view returns (CosignV1.Cosign memory) {
        DataStructures.L2ToL1Msg memory message = DataStructures.L2ToL1Msg({
            sender: DataStructures.L2Actor(cosigning.hub, cosigning.version),
            recipient: DataStructures.L1Actor(on, block.chainid),
            content: Hash.sha256ToField(preimage)
        });
        bytes32 digest = CosignV1.digest(
            cosigning.teeRegistry,
            archiveRoot,
            Hash.sha256ToField(message),
            Epoch.unwrap(epoch),
            (1 << pathLength) + leafIndex
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return CosignV1.Cosign(checkpoint, abi.encodePacked(r, s, v));
    }

    function _exitCosign(address on, address payee, uint256 amount, Epoch epoch, uint256 leafIndex, uint256 pathLength)
        internal
        view
        returns (CosignV1.Cosign memory)
    {
        return
            _cosign(ENCLAVE_KEY, on, _exitPreimage(payee, amount), epoch, leafIndex, pathLength, 1, cosigning.archive1);
    }

    function _ragequitCosign(
        address on,
        address payee,
        uint256 amount,
        uint256 label,
        Epoch epoch,
        uint256 leafIndex,
        uint256 pathLength
    ) internal view returns (CosignV1.Cosign memory) {
        return _cosign(
            ENCLAVE_KEY,
            on,
            _ragequitPreimage(payee, amount, label),
            epoch,
            leafIndex,
            pathLength,
            1,
            cosigning.archive1
        );
    }

    /// Epoch 1, leaf 0 of an empty path: what the capturing Outbox accepts for any message.
    function _exitCosign(address on, address payee, uint256 amount) internal view returns (CosignV1.Cosign memory) {
        return _exitCosign(on, payee, amount, Epoch.wrap(1), 0, 0);
    }

    function _ragequitCosign(address on, address payee, uint256 amount, uint256 label)
        internal
        view
        returns (CosignV1.Cosign memory)
    {
        return _ragequitCosign(on, payee, amount, label, Epoch.wrap(1), 0, 0);
    }
}
