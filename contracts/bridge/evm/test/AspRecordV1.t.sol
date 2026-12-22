// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

/// The ASP record signature as `packages/bridge-spec/README.md` states it (§ The ASP record signature), rebuilt from
/// that layout alone against `packages/bridge-spec/vectors/asp-record-v1.json`: each case's words in their ranges, its
/// 384-byte preimage, the `sha256` digest, and the signer `ecrecover` gives for the raw digest. The case count is
/// written here by hand, so a generator that drops a case still fails. `BRIDGE_SPEC_ASP_VECTORS` points the suite at
/// another copy inside the read grant.
contract AspRecordV1Test is Test {
    uint256 internal constant CASES = 6;
    uint256 internal constant WORDS = 12;
    string internal constant ASCII = "pp.bridge.asp.record.v1";
    /// The BN254 scalar field modulus.
    uint256 internal constant P = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    uint256 internal constant U64_MAX = type(uint64).max;

    string internal json;

    function setUp() public {
        json = vm.readFile(
            vm.envOr("BRIDGE_SPEC_ASP_VECTORS", string("../../../packages/bridge-spec/vectors/asp-record-v1.json"))
        );
    }

    function test_count() public view {
        assertTrue(vm.keyExistsJson(json, string.concat(".cases[", vm.toString(CASES - 1), "]")), "cases");
        assertFalse(vm.keyExistsJson(json, string.concat(".cases[", vm.toString(CASES), "]")), "cases");
    }

    /// Word 0 is the ASCII tag read as a big-endian integer.
    function test_tag() public view {
        assertEq(vm.parseJsonString(json, ".ascii"), ASCII, "ascii");
        assertEq(vm.parseJsonBytes32(json, ".tag"), _tag(), "tag");
    }

    function test_cases() public view {
        for (uint256 i; i < CASES; ++i) {
            string memory row = string.concat("cases[", vm.toString(i), "]");
            string memory c = string.concat(".", row, ".");
            bytes32[WORDS] memory w = _words(c, row);
            bytes memory preimage = abi.encode(w);
            assertEq(preimage, vm.parseJsonBytes(json, string.concat(c, "preimage")), string.concat(row, " preimage"));
            bytes32 digest = sha256(preimage);
            assertEq(digest, vm.parseJsonBytes32(json, string.concat(c, "digest")), string.concat(row, " digest"));
            bytes memory signature = vm.parseJsonBytes(json, string.concat(c, "signature"));
            address signer = vm.parseJsonAddress(json, string.concat(c, "signer"));
            assertEq(_recover(digest, signature), signer, string.concat(row, " signer"));
            // Every word is in the digest: changing any one changes it, and the signature no longer recovers.
            for (uint256 k; k < WORDS; ++k) {
                string memory at = string.concat(row, " word ", vm.toString(k));
                w[k] ^= bytes32(uint256(1));
                bytes32 other = sha256(abi.encode(w));
                w[k] ^= bytes32(uint256(1));
                assertNotEq(other, digest, at);
                assertNotEq(_recover(other, signature), signer, at);
            }
        }
    }

    /// The README's twelve words in its order, each value held to its range there.
    function _words(string memory c, string memory row) internal view returns (bytes32[WORDS] memory w) {
        w[0] = _tag();
        w[1] = _ranged(c, row, "chainId", 1, type(uint256).max);
        w[2] = _ranged(c, row, "rollupVersion", 0, type(uint256).max);
        w[3] = vm.parseJsonBytes32(json, string.concat(c, "registry"));
        _assertIn(uint256(w[3]), 1, P - 1, row, "registry");
        w[4] = _ranged(c, row, "sequence", 0, U64_MAX);
        w[5] = _ranged(c, row, "poolRoot", 1, P - 1);
        w[6] = _ranged(c, row, "birthRoot", 0, P - 1);
        w[7] = _ranged(c, row, "l1Block", 0, U64_MAX);
        w[8] = _ranged(c, row, "rootTime", 0, U64_MAX);
        w[9] = _ranged(c, row, "root", 1, P - 1);
        w[10] = _ranged(c, row, "priorRoot", 0, P - 1);
        w[11] = _ranged(c, row, "signedAt", 0, U64_MAX);
    }

    function _ranged(string memory c, string memory row, string memory key, uint256 lo, uint256 hi)
        internal
        view
        returns (bytes32)
    {
        uint256 v = vm.parseJsonUint(json, string.concat(c, key));
        _assertIn(v, lo, hi, row, key);
        return bytes32(v);
    }

    function _assertIn(uint256 v, uint256 lo, uint256 hi, string memory row, string memory key) internal pure {
        string memory at = string.concat(row, " ", key);
        assertGe(v, lo, at);
        assertLe(v, hi, at);
    }

    function _tag() internal pure returns (bytes32) {
        bytes memory a = bytes(ASCII);
        uint256 word;
        for (uint256 i; i < a.length; ++i) {
            word = (word << 8) | uint8(a[i]);
        }
        return bytes32(word);
    }

    /// The signer of a raw digest from its 65 bytes `r ‖ s ‖ v`, with no prefix.
    function _recover(bytes32 digest, bytes memory signature) internal pure returns (address) {
        assertEq(signature.length, 65, "signature length");
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly ("memory-safe") {
            r := mload(add(signature, 32))
            s := mload(add(signature, 64))
            v := byte(0, mload(add(signature, 96)))
        }
        return ecrecover(digest, v, r, s);
    }
}
