// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {ECDSA} from "@oz/utils/cryptography/ECDSA.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";

import {BridgeMessageV1} from "../src/libraries/BridgeMessageV1.sol";
import {CosignV1} from "../src/libraries/CosignV1.sol";

/// `CosignV1` and the portal's message and leaf-id rules against `packages/bridge-spec/vectors/cosign-v1.json`.
contract CosignV1Test is Test {
    /// Written by hand, so a generator that drops a case together with its count still fails.
    uint256 internal constant CASES = 14;

    string internal json;

    function setUp() public {
        json = vm.readFile("../../../packages/bridge-spec/vectors/cosign-v1.json");
    }

    function test_tagAndCount() public view {
        assertEq(vm.parseJsonBytes32(json, ".tag.value"), CosignV1.COSIGN_EXIT_V1);
        assertEq(vm.parseJsonUint(json, ".counts.cases"), CASES);
        assertEq(vm.parseJsonKeys(json, string.concat(".cases[", vm.toString(CASES - 1), "]")).length, 20);
        assertFalse(vm.keyExistsJson(json, string.concat(".cases[", vm.toString(CASES), "]")));
    }

    function test_everyCase() public view {
        for (uint256 i; i < CASES; ++i) {
            string memory c = string.concat(".cases[", vm.toString(i), "].");
            bytes32 messageHash = _messageHash(c);
            assertEq(messageHash, _b32(c, "messageHash"), "messageHash");
            uint256 leafId = (1 << vm.parseJsonUint(json, string.concat(c, "pathLength"))) + _u(c, "leafIndex");
            assertEq(leafId, _u(c, "leafId"), "leafId");
            address registry = vm.parseJsonAddress(json, string.concat(c, "teeRegistry"));
            bytes32 archiveRoot = _b32(c, "archiveRoot");
            uint256 epoch = _u(c, "epoch");
            assertEq(
                abi.encode(CosignV1.COSIGN_EXIT_V1, registry, archiveRoot, messageHash, epoch, leafId),
                vm.parseJsonBytes(json, string.concat(c, "preimage")),
                "preimage"
            );
            bytes32 digest = CosignV1.digest(registry, archiveRoot, messageHash, epoch, leafId);
            assertEq(digest, _b32(c, "digest"), "digest");
            assertEq(
                ECDSA.recover(digest, vm.parseJsonBytes(json, string.concat(c, "signature"))),
                vm.parseJsonAddress(json, string.concat(c, "signer")),
                "signer"
            );
        }
    }

    function _messageHash(string memory c) internal view returns (bytes32) {
        address payee = vm.parseJsonAddress(json, string.concat(c, "payee"));
        bytes32 content = keccak256(bytes(vm.parseJsonString(json, string.concat(c, "kind")))) == keccak256("exit")
            ? BridgeMessageV1.exitContent(payee, _u(c, "amount"))
            : BridgeMessageV1.ragequitContent(payee, _u(c, "amount"), _u(c, "label"));
        assertEq(content, _b32(c, "content"), "content");
        return Hash.sha256ToField(
            DataStructures.L2ToL1Msg({
                sender: DataStructures.L2Actor(_b32(c, "hub"), _u(c, "rollupVersion")),
                recipient: DataStructures.L1Actor(
                    vm.parseJsonAddress(json, string.concat(c, "portal")), _u(c, "chainId")
                ),
                content: content
            })
        );
    }

    function _b32(string memory c, string memory key) internal view returns (bytes32) {
        return vm.parseJsonBytes32(json, string.concat(c, key));
    }

    function _u(string memory c, string memory key) internal view returns (uint256) {
        return uint256(_b32(c, key));
    }
}
