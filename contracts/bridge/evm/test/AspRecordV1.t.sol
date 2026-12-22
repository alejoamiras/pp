// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

/// The ASP record signature as `packages/bridge-spec/README.md` states it (§ The ASP record signature), rebuilt from
/// that layout alone against `packages/bridge-spec/vectors/asp-record-v1.json`: each case's words in their ranges, its
/// 384-byte preimage, the `sha256` digest, the signature's form, and the signer `ecrecover` gives for the raw digest.
/// The case count and the two edge rows are written here by hand. The suite detects a changed case count or incorrect
/// endpoints in either edge row. `BRIDGE_SPEC_ASP_VECTORS` points the suite at another copy inside the read grant.
contract AspRecordV1Test is Test {
    uint256 internal constant CASES = 6;
    uint256 internal constant WORDS = 12;
    string internal constant ASCII = "pp.bridge.asp.record.v1";
    /// The BN254 scalar field modulus.
    uint256 internal constant P = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    /// Half the secp256k1 group order: the largest `s` a verifier takes.
    uint256 internal constant HALF_N = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;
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

    /// The first case holds every word at the bottom of its range, the second at the top.
    function test_edges() public view {
        uint256[WORDS] memory low = [uint256(_tag()), 1, 0, 1, 0, 1, 0, 0, 0, 1, 0, 0];
        uint256 max = type(uint256).max;
        uint256[WORDS] memory high =
            [uint256(_tag()), max, max, P - 1, U64_MAX, P - 1, P - 1, U64_MAX, U64_MAX, P - 1, P - 1, U64_MAX];
        bytes32[WORDS] memory first = _words(".cases[0].", "cases[0]");
        bytes32[WORDS] memory second = _words(".cases[1].", "cases[1]");
        // Word 0 is the tag, which `test_tag` holds.
        for (uint256 k = 1; k < WORDS; ++k) {
            assertEq(uint256(first[k]), low[k], string.concat("cases[0] word ", vm.toString(k)));
            assertEq(uint256(second[k]), high[k], string.concat("cases[1] word ", vm.toString(k)));
        }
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
            address recovered = _recover(digest, signature, row);
            assertNotEq(recovered, address(0), string.concat(row, " signer"));
            assertEq(recovered, signer, string.concat(row, " signer"));
            // Every word is in the digest: changing any one changes it, and the signature recovers another address.
            for (uint256 k; k < WORDS; ++k) {
                string memory at = string.concat(row, " word ", vm.toString(k));
                w[k] ^= bytes32(uint256(1));
                bytes32 other = sha256(abi.encode(w));
                w[k] ^= bytes32(uint256(1));
                assertNotEq(other, digest, at);
                assertNotEq(_recover(other, signature, row), signer, at);
            }
        }
    }

    /// The README's twelve words in its order, each value held to its range there where that is narrower than a word.
    function _words(string memory c, string memory row) internal view returns (bytes32[WORDS] memory w) {
        w[0] = _tag();
        w[1] = bytes32(_atLeast1(_u(c, "chainId"), row, "chainId"));
        w[2] = bytes32(_u(c, "rollupVersion"));
        w[3] = bytes32(_field(uint256(vm.parseJsonBytes32(json, string.concat(c, "registry"))), true, row, "registry"));
        w[4] = bytes32(_u64(c, row, "sequence"));
        w[5] = bytes32(_field(_u(c, "poolRoot"), true, row, "poolRoot"));
        w[6] = bytes32(_field(_u(c, "birthRoot"), false, row, "birthRoot"));
        w[7] = bytes32(_u64(c, row, "l1Block"));
        w[8] = bytes32(_u64(c, row, "rootTime"));
        w[9] = bytes32(_field(_u(c, "root"), true, row, "root"));
        w[10] = bytes32(_field(_u(c, "priorRoot"), false, row, "priorRoot"));
        w[11] = bytes32(_u64(c, row, "signedAt"));
    }

    function _u(string memory c, string memory key) internal view returns (uint256) {
        return vm.parseJsonUint(json, string.concat(c, key));
    }

    function _u64(string memory c, string memory row, string memory key) internal view returns (uint256 v) {
        v = _u(c, key);
        assertLe(v, U64_MAX, string.concat(row, " ", key));
    }

    function _field(uint256 v, bool nonzero, string memory row, string memory key) internal pure returns (uint256) {
        assertLt(v, P, string.concat(row, " ", key));
        return nonzero ? _atLeast1(v, row, key) : v;
    }

    function _atLeast1(uint256 v, string memory row, string memory key) internal pure returns (uint256) {
        assertGe(v, 1, string.concat(row, " ", key));
        return v;
    }

    function _tag() internal pure returns (bytes32) {
        bytes memory a = bytes(ASCII);
        uint256 word;
        for (uint256 i; i < a.length; ++i) {
            word = (word << 8) | uint8(a[i]);
        }
        return bytes32(word);
    }

    /// The signer of a raw digest from its 65 bytes `r ‖ s ‖ v`, held to the form a verifier takes.
    function _recover(bytes32 digest, bytes memory signature, string memory row) internal pure returns (address) {
        assertEq(signature.length, 65, string.concat(row, " signature length"));
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly ("memory-safe") {
            r := mload(add(signature, 32))
            s := mload(add(signature, 64))
            v := byte(0, mload(add(signature, 96)))
        }
        assertTrue(v == 27 || v == 28, string.concat(row, " signature v"));
        assertLe(uint256(s), HALF_N, string.concat(row, " signature s"));
        return ecrecover(digest, v, r, s);
    }
}
