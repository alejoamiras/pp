// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {ECDSA} from "@oz/utils/cryptography/ECDSA.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";

import {Errors} from "../src/tee/Errors.sol";
import {INitroValidator} from "../src/tee/TEERegistrationLib.sol";
import {TeeRegistry} from "../src/tee/TeeRegistry.sol";
import {CborElement} from "../src/tee/nitro/CborDecode.sol";
import {ICertManager} from "../src/tee/nitro/ICertManager.sol";
import {CapturingInbox, FakeRegistry, FakeRollup} from "./mocks/AztecFakes.sol";
import {MockNitroValidator} from "./mocks/MockNitroValidator.sol";

/// A real AWS Nitro attestation, recorded from a TEST-ONLY enclave image, registered through the vendored
/// `CertManager` and `NitroValidator` with block time pinned to the attestation's. The image co-signs without
/// checking, so its PCR0 is pinned here, on a throwaway chain, and denylisted for every other deploy. It was recorded
/// under the earlier domain `oxide-tee/v1`, so the registry here binds that domain; the deployed one refuses it. Each
/// refusal is followed by the call that differs only in the refused value and succeeds.
contract NitroRealFixtureTest is Test {
    string internal constant FIXTURE = "test/fixtures/nitro-run2.TEST-ONLY-PCR0.json";
    uint256 internal constant VERSION = 4242;
    bytes32 internal constant HUB = bytes32(uint256(0x4b));
    /// The paths the deploy tools read, so the fixture runs the code they deploy.
    string internal constant CERT_MANAGER = "out/CertManager.sol/CertManager.json";
    string internal constant NITRO_VALIDATOR = "out/NitroValidator.sol/NitroValidator.json";
    uint256 internal constant EIP170_LIMIT = 24_576;
    /// sha256(`pp.bridge.v1` ‖ the recording's four key words); the enclave's and tee-signer's tests pin it too.
    bytes32 internal constant DEPLOYED_DOMAIN_VECTOR = 0xe4241a4f0006a81ea91e6b2b63c0a823e8e25e497f1b93c11c82a8201bb9c9a2;
    /// `REGISTER_GAS.registerTee` of packages/testnet/src/tee-register.ts, the limit `tee-register` sends it with.
    uint256 internal constant REGISTER_TEE_GAS = 1_500_000;

    ICertManagerViews internal certs;
    INitroValidator internal validator;
    TeeRegistry internal registry;
    CapturingInbox internal inbox;
    IRegistry internal rollups;

    string internal json;
    uint256 internal validationTime;
    bytes internal tbs;
    bytes internal signature;
    bytes internal leaf;
    bytes[] internal cabundle;
    bytes32[4] internal keys;

    function setUp() public {
        json = vm.readFile(FIXTURE);
        bytes memory pcr0 = vm.parseJsonBytes(json, ".pcr0");
        assertEq(keccak256(pcr0), vm.parseJsonBytes32(json, ".pcr0Keccak"), "fixture pcr0Keccak");
        validationTime = vm.parseJsonUint(json, ".validationTime");
        assertEq(validationTime, vm.parseJsonUint(json, ".attestation.timestampMs") / 1000, "fixture validationTime");
        tbs = vm.parseJsonBytes(json, ".attestation.attestationTbs");
        signature = vm.parseJsonBytes(json, ".attestation.signature");
        leaf = vm.parseJsonBytes(json, ".attestation.leafCertificate");
        cabundle = vm.parseJsonBytesArray(json, ".attestation.cabundle");
        string[4] memory names = ["publicKeyX", "publicKeyY", "encPubKeyX", "encPubKeyY"];
        for (uint256 i; i < 4; ++i) {
            keys[i] = vm.parseJsonBytes32(json, string.concat(".attestation.userData.", names[i]));
        }

        vm.warp(validationTime);
        certs = _deployCertManager();
        validator = INitroValidator(vm.deployCode(NITRO_VALIDATOR, abi.encode(certs)));
        assertLe(address(validator).code.length, EIP170_LIMIT, "NitroValidator over EIP-170");
        inbox = new CapturingInbox();
        rollups = IRegistry(address(new FakeRegistry(address(new FakeRollup(address(inbox), address(0))))));
        registry = _registryPinning(keccak256(pcr0));
    }

    /// The enclave key the attestation binds signed the fixture's recorded digest, so the registered signer is the
    /// image's own key and not one the harness supplied.
    function test_realAttestation_registersEnclaveKey() public {
        address tee = vm.parseJsonAddress(json, ".attestation.tee");
        assertFalse(registry.isTeeRegistered(tee));
        _stage();
        _register(registry, keys);
        assertTrue(registry.isTeeRegistered(tee));
        INitroValidator.Ptrs memory ptrs = validator.validateAttestation(tbs, signature);
        assertEq(ptrs.timestamp, vm.parseJsonUint(json, ".attestation.timestampMs"), "signed timestamp");

        bytes32 digest = vm.parseJsonBytes32(json, ".golden.digest");
        assertEq(ECDSA.recover(digest, vm.parseJsonBytes(json, ".golden.signature")), tee);
    }

    /// `_recordTee` sends the `register_signer` message the spec derives for the attested key (`registerSigner[0]` of
    /// the TS vectors), and every vector's leaf is `Hash.sha256ToField(L1ToL2Msg)` of its message, the hashing
    /// `Inbox.sendL2Message` applies (`CapturingInbox` records the message and hashes nothing). Named after its
    /// section, so the vectors' mutation run reads it.
    function test_registerSigner() public {
        string memory v =
            vm.readFile(vm.envOr("BRIDGE_SPEC_VECTORS", string("../../../packages/bridge-spec/vectors/v1.json")));
        assertEq(vm.parseJsonBytes32(v, ".registerSigner[0].publicKeyX"), keys[0], "vector 0 is the attested key");
        assertEq(vm.parseJsonBytes32(v, ".registerSigner[0].publicKeyY"), keys[1], "vector 0 is the attested key");
        _stage();
        _register(registry, keys);
        assertEq(inbox.sent(), 1, "one message");
        assertEq(inbox.lastSender(), address(registry), "sender");
        assertEq(inbox.lastBridge(), vm.parseJsonBytes32(v, ".registerSigner[0].teeL2Recipient"), "recipient");
        assertEq(inbox.lastVersion(), vm.parseJsonUint(v, ".registerSigner[0].rollupVersion"), "rollup version");
        assertEq(inbox.lastContentHash(), vm.parseJsonBytes32(v, ".registerSigner[0].content"), "content");
        assertEq(inbox.lastSecretHash(), vm.parseJsonBytes32(v, ".registerSigner[0].secretHash"), "secret hash");

        uint256 n = vm.parseJsonUint(v, ".counts.registerSigner");
        assertGt(n, 1, "vectors");
        for (uint256 i; i < n; ++i) {
            string memory r = string.concat(".registerSigner[", vm.toString(i), "].");
            bytes memory call = abi.encodeWithSignature(
                "register_signer(bytes32,bytes32)",
                vm.parseJsonBytes32(v, string.concat(r, "publicKeyX")),
                vm.parseJsonBytes32(v, string.concat(r, "publicKeyY"))
            );
            assertEq(call, vm.parseJsonBytes(v, string.concat(r, "preimage")), r);
            bytes32 content = vm.parseJsonBytes32(v, string.concat(r, "content"));
            assertEq(Hash.sha256ToField(call), content, r);
            DataStructures.L1ToL2Msg memory m = DataStructures.L1ToL2Msg({
                sender: DataStructures.L1Actor(
                    vm.parseJsonAddress(v, string.concat(r, "teeRegistry")),
                    vm.parseJsonUint(v, string.concat(r, "chainId"))
                ),
                recipient: DataStructures.L2Actor(
                    vm.parseJsonBytes32(v, string.concat(r, "teeL2Recipient")),
                    vm.parseJsonUint(v, string.concat(r, "rollupVersion"))
                ),
                content: content,
                secretHash: vm.parseJsonBytes32(v, string.concat(r, "secretHash")),
                index: vm.parseJsonUint(v, string.concat(r, "index"))
            });
            assertEq(Hash.sha256ToField(m), vm.parseJsonBytes32(v, string.concat(r, "leaf")), r);
        }
    }

    function test_rootCertificate_isThePinnedRoot() public view {
        assertEq(keccak256(cabundle[0]), certs.ROOT_CA_CERT_HASH());
    }

    function test_alteredDocumentOrSignature_isRefused() public {
        _stageCerts();
        bytes memory altered = bytes.concat(tbs);
        altered[altered.length - 1] ^= 0x01;
        bytes32 alteredHash = registry.verifyTeeAttestationHash(altered);
        vm.expectRevert(bytes("invalid sig"));
        registry.verifyTeeAttestationSig(alteredHash, signature, keccak256(leaf));

        bytes32 tbsHash = registry.verifyTeeAttestationHash(tbs);
        bytes memory forged = bytes.concat(signature);
        forged[0] ^= 0x01;
        vm.expectRevert(bytes("invalid sig"));
        registry.verifyTeeAttestationSig(tbsHash, forged, keccak256(leaf));

        vm.expectRevert(bytes("invalid sig"));
        registry.registerTee(tbs, forged, keys[0], keys[1], keys[2], keys[3]);
        _register(registry, keys);
    }

    /// A pair staged by another caller, for another certificate `CertManager` cached with the leaf's key, leaves the
    /// pair of the document's own certificate: `registerTee` finds it within `tee-register`'s gas limit, whichever of
    /// the two was staged first.
    function test_signatureStagedAgainstAnotherLeaf_leavesTheDocumentsOwnPair() public {
        _registerBesideAnotherLeaf(false);
    }

    function test_signatureStagedAgainstAnotherLeafFirst_leavesTheDocumentsOwnPair() public {
        _registerBesideAnotherLeaf(true);
    }

    function _registerBesideAnotherLeaf(bool otherFirst) internal {
        bytes32 parent = _stageCerts();
        bytes memory other = bytes.concat(leaf, hex"00");
        address anyone = address(0xA11CE);
        vm.prank(anyone);
        registry.verifyTeeClientCert(other, parent);
        assertEq(certs.getVerified(keccak256(other)).pubKey, certs.getVerified(keccak256(leaf)).pubKey, "same key");
        bytes32 tbsHash = registry.verifyTeeAttestationHash(tbs);
        if (otherFirst) {
            vm.prank(anyone);
            registry.verifyTeeAttestationSig(tbsHash, signature, keccak256(other));
        }
        registry.verifyTeeAttestationSig(tbsHash, signature, keccak256(leaf));
        if (!otherFirst) {
            vm.prank(anyone);
            registry.verifyTeeAttestationSig(tbsHash, signature, keccak256(other));
        }
        registry.registerTee{gas: REGISTER_TEE_GAS}(tbs, signature, keys[0], keys[1], keys[2], keys[3]);
        assertTrue(registry.isTeeRegistered(vm.parseJsonAddress(json, ".attestation.tee")));
    }

    function test_unapprovedPcr0_isRefused() public {
        _stage();
        bytes32 pcr0Hash = vm.parseJsonBytes32(json, ".pcr0Keccak");
        TeeRegistry other = _registryPinning(keccak256("another image"));
        vm.expectRevert(abi.encodeWithSelector(Errors.TEERegistration__UnapprovedTEEPcr0.selector, pcr0Hash));
        _register(other, keys);
        _register(registry, keys);
    }

    function test_keysOtherThanAttested_areRefused() public {
        _stage();
        Vm.Wallet memory w = vm.createWallet(0x5742A);
        bytes32[4] memory otherSigner = [bytes32(w.publicKeyX), bytes32(w.publicKeyY), keys[2], keys[3]];
        bytes32[4] memory otherEncryption = [keys[0], keys[1], keys[3], keys[2]];
        vm.expectRevert(Errors.TEERegistration__InvalidTEERegistrationUserData.selector);
        _register(registry, otherSigner);
        vm.expectRevert(Errors.TEERegistration__InvalidTEERegistrationUserData.selector);
        _register(registry, otherEncryption);
        _register(registry, keys);
    }

    /// A registry binding the deployed domain refuses the recording at the user-data check, and nothing else differs.
    function test_deployedDomain_refusesTheRecording() public {
        _stage();
        TeeRegistry deployed = new TeeRegistry(
            vm.parseJsonBytes32(json, ".pcr0Keccak"), certs, INitroValidator(address(validator)), rollups, VERSION, HUB
        );
        vm.expectRevert(Errors.TEERegistration__InvalidTEERegistrationUserData.selector);
        _register(deployed, keys);
        _register(registry, keys);
    }

    /// The deployed registry recomputes the shared vector from the recording's keys: registration through the mock
    /// validator, which hands it the vector as the document's user data, succeeds only if the two agree.
    function test_deployedDomain_givesTheSharedVector() public {
        (TeeRegistry deployed, MockNitroValidator mock, bytes memory pcr0) = _mockValidated();
        mock.setRegistrationPtrs(uint64(block.timestamp * 1000), 0, pcr0.length);
        deployed.registerTee(abi.encodePacked(pcr0, DEPLOYED_DOMAIN_VECTOR), "", keys[0], keys[1], keys[2], keys[3]);
    }

    /// The registry takes an attestation for one hour after the enclave produced it. Block time is whole seconds,
    /// so the attestation's own second plus an hour is the last one accepted.
    function test_attestationPastMaxAge_isRefused() public {
        _stage();
        uint256 maxAge = registry.TEE_ATTESTATION_MAX_AGE();
        assertEq(maxAge, 1 hours);
        vm.warp(validationTime + maxAge + 1);
        vm.expectRevert(Errors.TEERegistration__StaleTEEAttestation.selector);
        _register(registry, keys);
        vm.warp(validationTime + maxAge);
        _register(registry, keys);
    }

    /// Why block time is pinned: the leaf certificate lives a few hours, and past it no step accepts it, whether the
    /// certificate is already verified, verified afresh, or used to verify the attestation's signature.
    function test_expiredLeafCertificate_isRefused() public {
        bytes32 parent = _stageCerts();
        ICertManagerViews freshCerts = _deployCertManager();
        for (uint256 i = 1; i < cabundle.length; ++i) {
            freshCerts.verifyCACert(cabundle[i], keccak256(cabundle[i - 1]));
        }
        bytes32 freshParent = keccak256(cabundle[cabundle.length - 1]);
        bytes32 tbsHash = registry.verifyTeeAttestationHash(tbs);
        uint256 notAfter = certs.getVerified(keccak256(leaf)).notAfter;
        assertGt(notAfter, validationTime);
        assertLt(notAfter, validationTime + 1 days);

        vm.warp(notAfter + 1);
        vm.expectRevert(bytes("cert expired"));
        registry.verifyTeeClientCert(leaf, parent);
        vm.expectRevert(bytes("certificate not valid anymore"));
        freshCerts.verifyClientCert(leaf, freshParent);
        vm.expectRevert(bytes("leaf cert expired"));
        registry.verifyTeeAttestationSig(tbsHash, signature, keccak256(leaf));

        vm.warp(notAfter);
        registry.verifyTeeClientCert(leaf, parent);
        freshCerts.verifyClientCert(leaf, freshParent);
        registry.verifyTeeAttestationSig(tbsHash, signature, keccak256(leaf));
    }

    /// A certificate whose signature its parent's key did not make is refused, every CA under the root as much as the
    /// leaf, and so is a CA or the leaf under a CA that did not issue it. Each wrong parent is tried before its
    /// certificate is verified.
    function test_certificateItsParentDidNotSign_isRefused() public {
        bytes32 parent = keccak256(cabundle[0]);
        vm.expectRevert(bytes("issuer / subject mismatch"));
        registry.verifyTeeCACert(cabundle[2], parent);
        for (uint256 i = 1; i < cabundle.length; ++i) {
            vm.expectRevert(bytes("invalid sig"));
            registry.verifyTeeCACert(_lastByteFlipped(cabundle[i]), parent);
            parent = registry.verifyTeeCACert(cabundle[i], parent);
        }
        vm.expectRevert(bytes("invalid sig"));
        registry.verifyTeeClientCert(_lastByteFlipped(leaf), parent);
        vm.expectRevert(bytes("issuer / subject mismatch"));
        registry.verifyTeeClientCert(leaf, keccak256(cabundle[1]));

        _stage();
        _register(registry, keys);
    }

    /// A certificate is refused before its validity starts, a CA as much as the leaf. The last CA's and the leaf's
    /// notBefore, read from their DER validity fields, are each pinned by a pair: refused one second before, accepted
    /// at it. Nothing is verified before this test.
    function test_certificateBeforeItsNotBefore_isRefused() public {
        uint256 lastCa = cabundle.length - 1;
        uint256 caNotBefore = 1_797_638_789;
        uint256 leafNotBefore = 1_797_638_887;
        vm.warp(caNotBefore - 1);
        bytes32 parent = keccak256(cabundle[0]);
        for (uint256 i = 1; i < lastCa; ++i) {
            parent = registry.verifyTeeCACert(cabundle[i], parent);
        }
        vm.expectRevert(bytes("certificate not valid yet"));
        registry.verifyTeeCACert(cabundle[lastCa], parent);
        vm.warp(caNotBefore);
        parent = registry.verifyTeeCACert(cabundle[lastCa], parent);

        vm.warp(leafNotBefore - 1);
        vm.expectRevert(bytes("certificate not valid yet"));
        registry.verifyTeeClientCert(leaf, parent);
        vm.warp(leafNotBefore);
        registry.verifyTeeClientCert(leaf, parent);
    }

    /// The registry keeps exactly the attested keys, the encryption key included, and the (key, index) the Inbox gave
    /// its `register_signer` leaf, and announces them in one `TEEAdded`. A signing key registers once: a second registration, from another caller, is
    /// refused, sends no leaf and changes neither record, and so is one through the mock validator with another
    /// encryption key and a later attestation. The Inbox holds one message first, so the leaf's index is not a default
    /// 0; `CapturingInbox` keys a message by its content and secret hashes.
    function test_registration_recordsTheAttestedKeysAndItsLeafOnce() public {
        address tee = vm.parseJsonAddress(json, ".attestation.tee");
        inbox.sendL2Message(
            DataStructures.L2Actor(bytes32(uint256(1)), VERSION), bytes32(uint256(2)), bytes32(uint256(3))
        );
        _stage();
        vm.recordLogs();
        (bytes32 key, uint256 index) = registry.registerTee(tbs, signature, keys[0], keys[1], keys[2], keys[3]);
        bytes32 leafKey = keccak256(abi.encode(inbox.lastContentHash(), inbox.lastSecretHash()));
        assertEq(key, leafKey, "returned leaf key");
        assertEq(index, 1, "returned leaf index");
        _assertRecorded(registry, tee, leafKey, 1);
        _assertAnnounced(vm.getRecordedLogs(), registry, tee, leafKey, 1);

        vm.prank(address(0xCA11E2));
        vm.expectRevert(Errors.TEERegistration__AlreadyRegistered.selector);
        _register(registry, keys);
        assertEq(inbox.sent(), 2, "one leaf per key");
        _assertRecorded(registry, tee, leafKey, 1);

        (TeeRegistry mocked, MockNitroValidator mock, bytes memory pcr0) = _mockValidated();
        uint64 nowMillis = uint64(block.timestamp * 1000);
        mock.setRegistrationPtrs(nowMillis, 0, pcr0.length);
        (key, index) =
            mocked.registerTee(abi.encodePacked(pcr0, DEPLOYED_DOMAIN_VECTOR), "", keys[0], keys[1], keys[2], keys[3]);
        bytes32 otherEncX = bytes32(uint256(keys[2]) ^ 1);
        bytes32 otherDigest = sha256(abi.encodePacked(bytes12("pp.bridge.v1"), keys[0], keys[1], otherEncX, keys[3]));
        mock.setRegistrationPtrs(nowMillis + 1000, 0, pcr0.length);
        vm.expectRevert(Errors.TEERegistration__AlreadyRegistered.selector);
        mocked.registerTee(abi.encodePacked(pcr0, otherDigest), "", keys[0], keys[1], otherEncX, keys[3]);
        assertEq(inbox.sent(), 3, "one leaf per signing key");
        _assertRecorded(mocked, tee, key, index);
    }

    /// Each unusable constructor argument is refused with its own error, and the configuration they depart from is
    /// accepted. Each refused deploy changes one argument, but the zero CertManager also takes a validator bound to
    /// none.
    function test_deploy_refusesEachUnusableConfiguration() public {
        bytes32 pcr0Hash = vm.parseJsonBytes32(json, ".pcr0Keccak");
        // A debug-mode enclave reports PCR0 as 48 zero bytes.
        bytes32 debugPcr0Hash = keccak256(new bytes(48));
        // Its CertManager is unset, so only the zero-CertManager check can refuse the deploy that uses it.
        MockNitroValidator unbound = new MockNitroValidator();
        ICertManager otherCerts = _deployCertManager();
        IRegistry noInbox = IRegistry(address(new FakeRegistry(address(new FakeRollup(address(0), address(0))))));

        vm.expectRevert(Errors.TEERegistration__ZeroTEEPcr0Hash.selector);
        new TeeRegistry(bytes32(0), certs, validator, rollups, VERSION, HUB);
        vm.expectRevert(Errors.TEERegistration__DebugModeTEEPcr0Hash.selector);
        new TeeRegistry(debugPcr0Hash, certs, validator, rollups, VERSION, HUB);
        vm.expectRevert(Errors.TeeRegistry__ZeroCertManager.selector);
        new TeeRegistry(pcr0Hash, ICertManager(address(0)), unbound, rollups, VERSION, HUB);
        vm.expectRevert(Errors.TeeRegistry__ZeroNitroValidator.selector);
        new TeeRegistry(pcr0Hash, certs, INitroValidator(address(0)), rollups, VERSION, HUB);
        vm.expectRevert(Errors.TeeRegistry__CertManagerMismatch.selector);
        new TeeRegistry(pcr0Hash, otherCerts, validator, rollups, VERSION, HUB);
        vm.expectRevert(Errors.TeeRegistry__ZeroL2Recipient.selector);
        new TeeRegistry(pcr0Hash, certs, validator, rollups, VERSION, bytes32(0));
        vm.expectRevert(Errors.TeeRegistry__ZeroInbox.selector);
        new TeeRegistry(pcr0Hash, certs, validator, noInbox, VERSION, HUB);

        new TeeRegistry(pcr0Hash, certs, validator, rollups, VERSION, HUB);
    }

    /// Through the mock validator, which hands the registry the user data it is given: a key that is no secp256k1 point
    /// is refused even when the user data binds it, and so is one with a coordinate of p or more that is on the curve
    /// mod p; user data declared as 31 or 33 bytes is refused even when the bytes behind it start with the key digest.
    /// Each digest is computed before its `expectRevert`: sha256 is a call, and would take the pending one.
    function test_offCurveKeyOrUserDataNot32Bytes_isRefused() public {
        (TeeRegistry deployed, MockNitroValidator mock, bytes memory pcr0) = _mockValidated();
        uint64 nowMillis = uint64(block.timestamp * 1000);
        uint256 p = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2f;
        // y with y² = 1³ + 7, and x with x³ + 7 = 1², each mod p.
        uint256 sqrt8 = 0x4218f20ae6c646b363db68605822fb14264ca8d2587fdd6fbc750d587e76a7ee;
        uint256 cbrtMinus6 = 0x1fe1e5ef3fceb5c135ab7741333ce5a6e80d68167653f6b2b24bcbcfaaaff507;
        assertEq(mulmod(sqrt8, sqrt8, p), 8, "(1, sqrt8) on the curve");
        assertEq(addmod(mulmod(cbrtMinus6, mulmod(cbrtMinus6, cbrtMinus6, p), p), 7, p), 1, "(cbrt-6, 1) on the curve");
        // (1, 1) is not on y² = x³ + 7; the other two are those points with one coordinate p larger.
        uint256[2][3] memory points = [[uint256(1), 1], [p + 1, sqrt8], [cbrtMinus6, p + 1]];
        mock.setRegistrationPtrs(nowMillis, 0, pcr0.length);
        for (uint256 i; i < points.length; ++i) {
            (bytes32 x, bytes32 y) = (bytes32(points[i][0]), bytes32(points[i][1]));
            bytes32 digest = sha256(abi.encodePacked(bytes12("pp.bridge.v1"), x, y, bytes32(0), bytes32(0)));
            vm.expectRevert(Errors.TEERegistration__OffCurveTEEPubKey.selector);
            deployed.registerTee(abi.encodePacked(pcr0, digest), "", x, y, bytes32(0), bytes32(0));
        }

        mock.setPtrs(_registrationPtrs(mock, nowMillis, pcr0.length, 31));
        vm.expectRevert(Errors.TEERegistration__InvalidTEERegistrationUserData.selector);
        deployed.registerTee(abi.encodePacked(pcr0, DEPLOYED_DOMAIN_VECTOR), "", keys[0], keys[1], keys[2], keys[3]);
        mock.setPtrs(_registrationPtrs(mock, nowMillis, pcr0.length, 33));
        vm.expectRevert(Errors.TEERegistration__InvalidTEERegistrationUserData.selector);
        deployed.registerTee(
            abi.encodePacked(pcr0, DEPLOYED_DOMAIN_VECTOR, bytes1(0)), "", keys[0], keys[1], keys[2], keys[3]
        );

        mock.setRegistrationPtrs(nowMillis, 0, pcr0.length);
        deployed.registerTee(abi.encodePacked(pcr0, DEPLOYED_DOMAIN_VECTOR), "", keys[0], keys[1], keys[2], keys[3]);
    }

    function _assertRecorded(TeeRegistry r, address tee, bytes32 key, uint256 index) internal view {
        (bytes32 pubKeyX, bytes32 pubKeyY, bytes32 encPubKeyX, bytes32 encPubKeyY) = r.$teeKeys(tee);
        assertEq(pubKeyX, keys[0], "signing key x");
        assertEq(pubKeyY, keys[1], "signing key y");
        assertEq(encPubKeyX, keys[2], "encryption key x");
        assertEq(encPubKeyY, keys[3], "encryption key y");
        (bytes32 recordedKey, uint256 recordedIndex) = r.$registrationMessages(tee);
        assertEq(recordedKey, key, "leaf key");
        assertEq(recordedIndex, index, "leaf index");
    }

    /// `logs` hold one `TEEAdded` from `r`, naming `tee`, the attested keys and the leaf's (key, index).
    function _assertAnnounced(Vm.Log[] memory logs, TeeRegistry r, address tee, bytes32 key, uint256 index)
        internal
        view
    {
        uint256 announced;
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter != address(r) || logs[i].topics[0] != TeeRegistry.TEEAdded.selector) continue;
            announced++;
            assertEq(logs[i].topics.length, 2, "TEEAdded indexes the tee alone");
            assertEq(logs[i].topics[1], bytes32(uint256(uint160(tee))), "TEEAdded tee");
            assertEq(logs[i].data, abi.encode(keys[0], keys[1], keys[2], keys[3], key, index), "TEEAdded keys and leaf");
        }
        assertEq(announced, 1, "one TEEAdded");
    }

    /// A registry binding the deployed domain behind the mock validator, which hands it the user data it is given.
    function _mockValidated() internal returns (TeeRegistry r, MockNitroValidator mock, bytes memory pcr0) {
        mock = new MockNitroValidator();
        mock.setCertManager(certs);
        pcr0 = vm.parseJsonBytes(json, ".pcr0");
        r = new TeeRegistry(keccak256(pcr0), certs, mock, rollups, VERSION, HUB);
    }

    /// The recorded certificates end in the low byte of their ECDSA signature's `s`.
    function _lastByteFlipped(bytes memory cert) internal pure returns (bytes memory flipped) {
        flipped = bytes.concat(cert);
        flipped[flipped.length - 1] ^= 0x01;
    }

    /// `setRegistrationPtrs`' layout (PCR0 at 0, user data right after it) with user data of `userDataLength` bytes.
    function _registrationPtrs(
        MockNitroValidator mock,
        uint64 timestampMillis,
        uint256 pcr0Length,
        uint256 userDataLength
    ) internal view returns (INitroValidator.Ptrs memory ptrs) {
        CborElement[] memory pcrs = new CborElement[](1);
        pcrs[0] = mock.ptr(0x40, 0, pcr0Length);
        ptrs = INitroValidator.Ptrs({
            moduleID: CborElement.wrap(0),
            timestamp: timestampMillis,
            digest: CborElement.wrap(0),
            pcrs: pcrs,
            cert: CborElement.wrap(0),
            cabundle: new CborElement[](0),
            publicKey: CborElement.wrap(0xf6),
            userData: mock.ptr(0x40, pcr0Length, userDataLength),
            nonce: CborElement.wrap(0xf6)
        });
    }

    function _registryPinning(bytes32 pcr0Hash) internal returns (TeeRegistry) {
        return new RecordedDomainTeeRegistry(pcr0Hash, certs, validator, rollups, VERSION, HUB);
    }

    /// cabundle[0] is the root `CertManager` pins at construction; each later certificate is checked against the one
    /// before it, and the leaf against the last.
    function _stageCerts() internal returns (bytes32 parent) {
        parent = keccak256(cabundle[0]);
        for (uint256 i = 1; i < cabundle.length; ++i) {
            parent = registry.verifyTeeCACert(cabundle[i], parent);
        }
        registry.verifyTeeClientCert(leaf, parent);
    }

    function _stage() internal {
        _stageCerts();
        bytes32 tbsHash = registry.verifyTeeAttestationHash(tbs);
        registry.verifyTeeAttestationSig(tbsHash, signature, keccak256(leaf));
    }

    function _register(TeeRegistry r, bytes32[4] memory k) internal {
        r.registerTee(tbs, signature, k[0], k[1], k[2], k[3]);
    }

    /// From its artifact, as the deploy does: the suite runs the bytecode the nitro compiler profile gives.
    function _deployCertManager() internal returns (ICertManagerViews) {
        ICertManagerViews deployed = ICertManagerViews(vm.deployCode(CERT_MANAGER));
        assertLe(address(deployed).code.length, EIP170_LIMIT, "CertManager over EIP-170");
        return deployed;
    }
}

/// The vendored `CertManager`'s views this suite reads, beyond `ICertManager`.
interface ICertManagerViews is ICertManager {
    function ROOT_CA_CERT_HASH() external view returns (bytes32);
    function getVerified(bytes32 certHash) external view returns (VerifiedCert memory);
}

/// Binds the domain the fixture was recorded under. Test-only, until the fixture is re-recorded under the bridge's own.
contract RecordedDomainTeeRegistry is TeeRegistry {
    constructor(
        bytes32 pcr0Hash,
        ICertManager certManager,
        INitroValidator nitroValidator,
        IRegistry rollupRegistry,
        uint256 rollupVersion,
        bytes32 l2Recipient
    ) TeeRegistry(pcr0Hash, certManager, nitroValidator, rollupRegistry, rollupVersion, l2Recipient) {}

    function _userDataDomain() internal pure override returns (bytes12) {
        return bytes12("oxide-tee/v1");
    }
}
