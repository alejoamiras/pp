// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";

import {ProcessorPortalImpl} from "../../src/ProcessorPortalImpl.sol";
import {IPrivacyPoolVault} from "../../src/interfaces/IPrivacyPoolVault.sol";
import {ITeeRegistry} from "../../src/tee/ITeeRegistry.sol";
import {SVM} from "./Svm.sol";

/// The portal with the two sha256 paths halmos cannot run replaced. The content hash becomes keccak:
/// the low 248 bits keep the result a field element like `sha256ToField`, and keep the 160 bits on
/// which halmos 0.3.3 treats keccak as injective. The co-signature check becomes a fresh symbolic
/// bool, so a proof holds whatever the enclave answers. Nothing else may differ from production:
/// `check-halmos.sh` compares this contract's compiled interface and storage with the portal's.
contract ProcessorPortalHarness is ProcessorPortalImpl {
    constructor(IRegistry registry, bytes32 l2Hub, IPrivacyPoolVault pool, ITeeRegistry teeRegistry)
        ProcessorPortalImpl(registry, l2Hub, pool, teeRegistry)
    {}

    function _contentHash(bytes memory preimage) internal pure override returns (bytes32) {
        return bytes32(uint256(keccak256(preimage)) & type(uint248).max);
    }

    function _verifyCosign(DataStructures.L2ToL1Msg memory, bytes32, Epoch, uint256, bytes calldata)
        internal
        view
        override
        returns (bool)
    {
        return SVM.createBool("cosign");
    }
}
