// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Vm} from "forge-std/Vm.sol";
import {ECDSA} from "@oz/utils/cryptography/ECDSA.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";

import {ProcessorPortalImpl} from "../src/ProcessorPortalImpl.sol";
import {CosignV2} from "../src/libraries/CosignV2.sol";
import {ITeeRegistry} from "../src/tee/ITeeRegistry.sol";
import {TeeRegistry} from "../src/tee/TeeRegistry.sol";
import {PortalFixture} from "./helpers/PortalFixture.sol";
import {CapturingInbox, CapturingOutbox, FakeRegistry, FakeRollup} from "./mocks/AztecFakes.sol";
import {MockCertManager} from "./mocks/MockCertManager.sol";
import {MockNitroValidator} from "./mocks/MockNitroValidator.sol";

/// Exits against the real `TeeRegistry`, its enclave registered through `MockNitroValidator` as on a
/// local chain. Each refusal is followed by the settle that differs only in the refused value and pays,
/// so no refusal can pass for one the portal makes of everything.
contract CosignTest is PortalFixture {
    bytes internal constant PCR0 =
        hex"6c46ecfc3b40e750e6c4516eb40b17ef00cb78685849f0e3432a3b7c5bcb8081d1e00e3aec74472dced21dd1a44efba2";
    uint256 internal constant STRANGER_KEY = 0x5742A;
    uint256 internal constant SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141;
    address internal constant PAYEE = address(0xBEEF);
    uint256 internal constant LABEL = 0x1abe1;

    TeeRegistry internal teeRegistry;

    function setUp() public {
        MockCertManager certs = new MockCertManager();
        MockNitroValidator validator = new MockNitroValidator();
        validator.setCertManager(certs);
        // Its own Inbox: the registration message is no bridge traffic.
        CapturingInbox teeInbox = new CapturingInbox();
        IRegistry teeRollups =
            IRegistry(address(new FakeRegistry(address(new FakeRollup(address(teeInbox), address(0))))));
        teeRegistry = new TeeRegistry(keccak256(PCR0), certs, validator, teeRollups, VERSION, HUB);
        _register(validator, ENCLAVE_KEY);
        outbox = new CapturingOutbox();
        _deployWith(address(outbox), ITeeRegistry(address(teeRegistry)));
        _bridge(portal, 1000);
    }

    function test_registeredEnclave_paysBothExits() public {
        assertTrue(teeRegistry.isTeeRegistered(vm.addr(ENCLAVE_KEY)));
        assertFalse(teeRegistry.isTeeRegistered(vm.addr(STRANGER_KEY)));
        _settleRagequit(portal, PAYEE, 400, LABEL);
        _settlePublicExit(portal, PAYEE, 600);
        assertEq(token.balanceOf(PAYEE), 1000);
        assertEq(portal.totalPaid(), 1000);
    }

    function test_malformedSignature_isRefused() public {
        CosignV2.Cosign memory good = _exitCosign(address(portal), PAYEE, 1);
        (bytes32 r, bytes32 s, uint8 v) = _split(good.signature);
        bytes32 highS = bytes32(SECP256K1_N - uint256(s));
        _exitRefused(
            CosignV2.Cosign(1, good.exitId, ""), abi.encodeWithSelector(ECDSA.ECDSAInvalidSignatureLength.selector, 0)
        );
        _exitRefused(
            CosignV2.Cosign(1, good.exitId, abi.encodePacked(r, highS, v == 27 ? uint8(28) : uint8(27))),
            abi.encodeWithSelector(ECDSA.ECDSAInvalidSignatureS.selector, highS)
        );
        _exitRefused(
            CosignV2.Cosign(1, good.exitId, abi.encodePacked(r, s, uint8(29))),
            abi.encodeWithSelector(ECDSA.ECDSAInvalidSignature.selector)
        );
        _exitPays(good);
    }

    function test_unregisteredSigner_isRefused() public {
        bytes32 exitId = _freshExitId();
        CosignV2.Cosign memory c =
            _cosign(STRANGER_KEY, address(portal), _exitPreimage(PAYEE, 1), exitId, 1, cosigning.archive1);
        _exitRefused(c, abi.encodeWithSelector(ProcessorPortalImpl.UnregisteredSigner.selector, vm.addr(STRANGER_KEY)));
        assertFalse(portal.exitPaid(exitId), "a refused settle marked its exit paid");
        _exitPays(_exitCosign(address(portal), PAYEE, 1, exitId));
    }

    /// A signature for any other message, exit id, archive, registry or chain recovers some other
    /// signer, which the registry lacks.
    function test_signatureBindsEveryWord() public {
        fakeRollup.setProven(2);
        fakeRollup.setArchive(2, bytes32(uint256(0xA2C2)));
        bytes memory preimage = _exitPreimage(PAYEE, 1);
        CosignV2.Cosign memory otherExit = _exitCosign(address(portal), PAYEE, 1);
        otherExit.exitId = _freshExitId();
        CosignV2.Cosign[6] memory wrong = [
            _exitCosign(address(portal), PAYEE, 2),
            _exitCosign(address(0xC10E), PAYEE, 1),
            otherExit,
            _cosign(ENCLAVE_KEY, address(portal), preimage, _freshExitId(), 2, cosigning.archive1),
            _signForRegistry(address(0x7EE), preimage),
            _signOnChain(1, preimage)
        ];
        for (uint256 i; i < wrong.length; ++i) {
            vm.expectPartialRevert(ProcessorPortalImpl.UnregisteredSigner.selector);
            portal.settlePublicExit(PAYEE, 1, Epoch.wrap(1), 1, 0, new bytes32[](0), wrong[i]);
            assertFalse(portal.exitPaid(wrong[i].exitId), "a refused settle marked its exit paid");
        }
        _exitPays(_exitCosign(address(portal), PAYEE, 1));
    }

    /// A signature over exit A carried as exit B recovers the signer of B's digest, which is no
    /// enclave: neither id is marked, and A then pays with its own signature.
    function test_signatureForAnotherExitId_isRefused() public {
        bytes32 a = _exitId(keccak256("l2 tx"), 0);
        bytes32 b = _exitId(keccak256("l2 tx"), 1);
        CosignV2.Cosign memory c = _exitCosign(address(portal), PAYEE, 1, a);
        c.exitId = b;
        DataStructures.L2ToL1Msg memory message = DataStructures.L2ToL1Msg({
            sender: DataStructures.L2Actor(HUB, VERSION),
            recipient: DataStructures.L1Actor(address(portal), block.chainid),
            content: Hash.sha256ToField(_exitPreimage(PAYEE, 1))
        });
        address recovered = ECDSA.recover(
            CosignV2.digest(address(teeRegistry), cosigning.archive1, Hash.sha256ToField(message), b), c.signature
        );
        assertFalse(teeRegistry.isTeeRegistered(recovered));
        _exitRefused(c, abi.encodeWithSelector(ProcessorPortalImpl.UnregisteredSigner.selector, recovered));
        assertFalse(portal.exitPaid(a) || portal.exitPaid(b), "a refused settle marked an exit paid");
        _exitPays(_exitCosign(address(portal), PAYEE, 1, a));
        assertTrue(portal.exitPaid(a) && !portal.exitPaid(b));
    }

    function test_ragequit_refusesAStrangerAndAnotherLabel() public {
        CosignV2.Cosign memory stranger = _cosign(
            STRANGER_KEY, address(portal), _ragequitPreimage(PAYEE, 1, LABEL), _freshExitId(), 1, cosigning.archive1
        );
        CosignV2.Cosign memory otherLabel = _ragequitCosign(address(portal), PAYEE, 1, LABEL + 1);
        CosignV2.Cosign memory good = _ragequitCosign(address(portal), PAYEE, 1, LABEL);
        vm.expectRevert(abi.encodeWithSelector(ProcessorPortalImpl.UnregisteredSigner.selector, vm.addr(STRANGER_KEY)));
        portal.settleRagequit(PAYEE, 1, LABEL, Epoch.wrap(1), 1, 0, new bytes32[](0), stranger);
        vm.expectPartialRevert(ProcessorPortalImpl.UnregisteredSigner.selector);
        portal.settleRagequit(PAYEE, 1, LABEL, Epoch.wrap(1), 1, 0, new bytes32[](0), otherLabel);
        portal.settleRagequit(PAYEE, 1, LABEL, Epoch.wrap(1), 1, 0, new bytes32[](0), good);
        assertEq(token.balanceOf(PAYEE), 1);
    }

    /// Checkpoint 0's genesis root is non-zero and signed here, so only the `cp ≠ 0` rule refuses it.
    function test_checkpointGuards() public {
        fakeRollup.setProven(3);
        fakeRollup.setArchive(3, bytes32(uint256(0xA2C3)));
        bytes memory preimage = _exitPreimage(PAYEE, 1);
        bytes32 e = _freshExitId();
        _exitRefused(
            _cosign(ENCLAVE_KEY, address(portal), preimage, e, 0, fakeRollup.archiveAt(0)),
            abi.encodeWithSelector(ProcessorPortalImpl.UnknownCheckpoint.selector, 0)
        );
        _exitRefused(
            _cosign(ENCLAVE_KEY, address(portal), preimage, e, 2, bytes32(0)),
            abi.encodeWithSelector(ProcessorPortalImpl.UnknownCheckpoint.selector, 2)
        );
        _exitRefused(
            _cosign(ENCLAVE_KEY, address(portal), preimage, e, 4, bytes32(uint256(0xA2C4))),
            abi.encodeWithSelector(ProcessorPortalImpl.UnprovenCheckpoint.selector, 4, 3)
        );
        _exitPays(_cosign(ENCLAVE_KEY, address(portal), preimage, e, 3, bytes32(uint256(0xA2C3))));
    }

    function test_mockValidator_refusesAnyChainButLocal() public {
        vm.chainId(1);
        vm.expectRevert(abi.encodeWithSelector(MockNitroValidator.NotLocalChain.selector, 1));
        new MockNitroValidator();
    }

    function _register(MockNitroValidator validator, uint256 key) internal {
        Vm.Wallet memory w = vm.createWallet(key);
        bytes32 x = bytes32(w.publicKeyX);
        bytes32 y = bytes32(w.publicKeyY);
        bytes32 userData = sha256(abi.encodePacked(bytes12("pp.bridge.v1"), x, y, bytes32(0), bytes32(0)));
        validator.setRegistrationPtrs(uint64(block.timestamp * 1000), 0, 48);
        teeRegistry.registerTee(abi.encodePacked(PCR0, userData), "", x, y, bytes32(0), bytes32(0));
    }

    function _signForRegistry(address registry_, bytes memory preimage) internal returns (CosignV2.Cosign memory c) {
        address kept = cosigning.teeRegistry;
        cosigning.teeRegistry = registry_;
        c = _cosign(ENCLAVE_KEY, address(portal), preimage, _freshExitId(), 1, cosigning.archive1);
        cosigning.teeRegistry = kept;
    }

    function _signOnChain(uint256 chainId, bytes memory preimage) internal returns (CosignV2.Cosign memory c) {
        uint256 kept = block.chainid;
        vm.chainId(chainId);
        c = _cosign(ENCLAVE_KEY, address(portal), preimage, _freshExitId(), 1, cosigning.archive1);
        vm.chainId(kept);
    }

    function _exitRefused(CosignV2.Cosign memory c, bytes memory revertData) internal {
        vm.expectRevert(revertData);
        portal.settlePublicExit(PAYEE, 1, Epoch.wrap(1), 1, 0, new bytes32[](0), c);
    }

    function _exitPays(CosignV2.Cosign memory c) internal {
        uint256 before = token.balanceOf(PAYEE);
        portal.settlePublicExit(PAYEE, 1, Epoch.wrap(1), 1, 0, new bytes32[](0), c);
        assertEq(token.balanceOf(PAYEE), before + 1);
    }

    function _split(bytes memory sig) internal pure returns (bytes32 r, bytes32 s, uint8 v) {
        assembly ("memory-safe") {
            r := mload(add(sig, 32))
            s := mload(add(sig, 64))
            v := byte(0, mload(add(sig, 96)))
        }
    }
}
