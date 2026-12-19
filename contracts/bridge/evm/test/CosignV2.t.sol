// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {ECDSA} from "@oz/utils/cryptography/ECDSA.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";

import {BridgeMessageV1} from "../src/libraries/BridgeMessageV1.sol";
import {CosignV2} from "../src/libraries/CosignV2.sol";

/// `CosignV2`, the exit id and the portal's message hash against `packages/bridge-spec/vectors/cosign-v2.json`.
/// The row counts are written here by hand, so a generator that drops rows together with their count still
/// fails. `BRIDGE_SPEC_COSIGN_VECTORS` points the suite at another copy inside the read grant. The mutation
/// run uses it, holds this contract to exactly these four tests and requires a flipped row's failure to name
/// it, so every `test_exitIds` and `test_cases` message starts with `exitIds[i]` or `cases[i]`.
contract CosignV2Test is Test {
    uint256 internal constant EXIT_IDS = 20;
    uint256 internal constant CASES = 14;

    string internal json;

    function setUp() public {
        json = vm.readFile(
            vm.envOr("BRIDGE_SPEC_COSIGN_VECTORS", string("../../../packages/bridge-spec/vectors/cosign-v2.json"))
        );
    }

    function test_counts() public view {
        _assertCount("exitIds", EXIT_IDS);
        _assertCount("cases", CASES);
    }

    /// The tag's ASCII read as a big-endian integer is the library's constant.
    function test_tag() public view {
        assertEq(vm.parseJsonUint(json, ".version"), 2, "version");
        assertEq(vm.parseJsonBytes32(json, ".tag.value"), CosignV2.COSIGN_EXIT_V2, "tag");
        bytes memory ascii = bytes(vm.parseJsonString(json, ".tag.ascii"));
        assertLe(ascii.length, 32, "tag");
        uint256 word;
        for (uint256 i; i < ascii.length; ++i) {
            word = (word << 8) | uint8(ascii[i]);
        }
        assertEq(bytes32(word), CosignV2.COSIGN_EXIT_V2, "tag");
    }

    function test_exitIds() public view {
        for (uint256 i; i < EXIT_IDS; ++i) {
            string memory row = string.concat("exitIds[", vm.toString(i), "]");
            string memory c = string.concat(".", row, ".");
            bytes32 exitId =
                sha256(abi.encode(_b32(c, "l2TxHash"), vm.parseJsonUint(json, string.concat(c, "indexInTx"))));
            assertEq(exitId, _b32(c, "exitId"), string.concat(row, " exitId"));
        }
    }

    function test_cases() public view {
        for (uint256 i; i < CASES; ++i) {
            string memory row = string.concat("cases[", vm.toString(i), "]");
            string memory c = string.concat(".", row, ".");
            bytes32 messageHash = _messageHash(c, row);
            assertEq(messageHash, _b32(c, "messageHash"), string.concat(row, " messageHash"));
            bytes32 exitId =
                sha256(abi.encode(_b32(c, "l2TxHash"), vm.parseJsonUint(json, string.concat(c, "indexInTx"))));
            assertEq(exitId, _b32(c, "exitId"), string.concat(row, " exitId"));
            address registry = vm.parseJsonAddress(json, string.concat(c, "teeRegistry"));
            bytes32 archiveRoot = _b32(c, "archiveRoot");
            assertEq(
                abi.encode(CosignV2.COSIGN_EXIT_V2, registry, archiveRoot, messageHash, exitId),
                vm.parseJsonBytes(json, string.concat(c, "preimage")),
                string.concat(row, " preimage")
            );
            bytes32 digest = CosignV2.digest(registry, archiveRoot, messageHash, exitId);
            assertEq(digest, _b32(c, "digest"), string.concat(row, " digest"));
            assertEq(
                ECDSA.recover(digest, vm.parseJsonBytes(json, string.concat(c, "signature"))),
                vm.parseJsonAddress(json, string.concat(c, "signer")),
                string.concat(row, " signer")
            );
        }
    }

    /// The message the portal rebuilds for the case's exit, its content checked on the way.
    function _messageHash(string memory c, string memory row) internal view returns (bytes32) {
        address payee = vm.parseJsonAddress(json, string.concat(c, "payee"));
        bytes32 content = keccak256(bytes(vm.parseJsonString(json, string.concat(c, "kind")))) == keccak256("exit")
            ? BridgeMessageV1.exitContent(payee, _u(c, "amount"))
            : BridgeMessageV1.ragequitContent(payee, _u(c, "amount"), _u(c, "label"));
        assertEq(content, _b32(c, "content"), string.concat(row, " content"));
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

    function _assertCount(string memory section, uint256 n) internal view {
        assertEq(vm.parseJsonUint(json, string.concat(".counts.", section)), n, section);
        assertTrue(vm.keyExistsJson(json, string.concat(".", section, "[", vm.toString(n - 1), "]")), section);
        assertFalse(vm.keyExistsJson(json, string.concat(".", section, "[", vm.toString(n), "]")), section);
    }

    function _b32(string memory c, string memory key) internal view returns (bytes32) {
        return vm.parseJsonBytes32(json, string.concat(c, key));
    }

    function _u(string memory c, string memory key) internal view returns (uint256) {
        return uint256(_b32(c, key));
    }
}
