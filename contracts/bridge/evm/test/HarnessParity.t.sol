// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Clones} from "@oz/proxy/Clones.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";

import {ProcessorPortalImpl} from "../src/ProcessorPortalImpl.sol";
import {IPrivacyPoolVault} from "../src/interfaces/IPrivacyPoolVault.sol";
import {BridgeMessageV1} from "../src/libraries/BridgeMessageV1.sol";
import {CosignV2} from "../src/libraries/CosignV2.sol";
import {ITeeRegistry} from "../src/tee/ITeeRegistry.sol";
import {ProcessorPortalHarness} from "./harness/ProcessorPortalHarness.sol";
import {PortalFixture} from "./helpers/PortalFixture.sol";
import {MockPoolVault} from "./mocks/MockPoolVault.sol";
import {PlainERC20} from "./mocks/MetadataERC20s.sol";
import {SvmStandIn, standInForSvm} from "./mocks/SvmStandIn.sol";
import {SVM} from "./harness/Svm.sol";

/// The symbolic proofs run on `ProcessorPortalHarness`. Here a harness clone and a production clone
/// take the same calls and must agree on everything but the content hash: success, revert data,
/// holdings, counters, payouts and message counts. The production clone gets a real co-signature,
/// by the registered key or by one the registry lacks, and the harness's stand-in for halmos gives
/// the matching answer; a refusal then differs only in its error, `UnregisteredSigner` for
/// `CosignRejected`. An exit id already paid on both is refused on both before the co-signature is
/// read, so that refusal must match exactly. Each clone has its own vault, since the mock
/// spends a nullifier once, and each proof's context is computed for its own clone. The controls
/// succeed on both, so a revert the two share cannot pass for agreement. Sweeps are compared too: the
/// sweep proof runs on the harness.
contract HarnessParityTest is PortalFixture {
    uint256 internal constant SEED = 1 << 100;
    uint256 internal constant STRANGER_KEY = 0x5742A;
    bytes32 internal constant PAID = bytes32(uint256(0xE1D));

    MockPoolVault internal twinVault;
    ProcessorPortalImpl internal twin;
    PlainERC20 internal other;

    struct Spend {
        uint256 nullifier;
        uint256 change;
        uint256 amount;
        uint256 tokenId;
        bytes32 secretHash;
    }

    struct Outcome {
        bool ok;
        bytes revertData;
        uint256 held;
        uint256 gross;
        uint256 paid;
        uint256 delivered;
        uint256 messages;
    }

    function setUp() public {
        _deploy();
        twinVault = new MockPoolVault();
        token.mint(address(twinVault), 1 << 200);
        vm.prank(address(factory));
        ProcessorPortalHarness harness = new ProcessorPortalHarness(
            registry, HUB, IPrivacyPoolVault(address(twinVault)), ITeeRegistry(address(tee))
        );
        standInForSvm(vm, true);
        twin = ProcessorPortalImpl(
            Clones.cloneDeterministicWithImmutableArgs(address(harness), abi.encodePacked(address(token)), bytes32(0))
        );

        other = new PlainERC20("Oth", "OTH");
        bytes memory reentry = abi.encodeCall(
            ProcessorPortalImpl.settlePublicExit,
            (
                address(0xBEEF),
                1,
                Epoch.wrap(1),
                1,
                0,
                new bytes32[](0),
                _exitCosign(address(portal), address(0xBEEF), 1)
            )
        );
        MockPoolVault[2] memory vaults = [vault, twinVault];
        for (uint256 i; i < 2; ++i) {
            other.mint(address(vaults[i]), 1 << 200);
            vaults[i].setOtherToken(other);
            vaults[i].setReentry(reentry);
        }

        Spend memory seed = Spend(1, 2, SEED, uint160(address(token)), SECRET_HASH);
        assertTrue(_bridge(portal, seed).ok && _bridge(twin, seed).ok, "seed bridge");
    }

    function test_controls_bridgeAndBothSettlesSucceedOnBoth() public {
        Spend memory s = Spend(7, 8, 1000, uint160(address(token)), SECRET_HASH);
        Outcome memory a = _bridge(portal, s);
        Outcome memory b = _bridge(twin, s);
        assertTrue(a.ok && b.ok, "bridge control");
        assertEq(a.messages, 1);
        _assertSame(a, b);

        bytes32 exitId = _freshExitId();
        a = _settle(portal, true, address(0xBEEF), 600, 1, true, exitId);
        b = _settle(twin, true, address(0xBEEF), 600, 1, true, exitId);
        assertTrue(a.ok && b.ok, "ragequit control");
        assertEq(a.delivered, 600);
        assertEq(a.messages, 1);
        _assertSame(a, b);

        exitId = _freshExitId();
        a = _settle(portal, false, address(0xBEEF), 400, 0, true, exitId);
        b = _settle(twin, false, address(0xBEEF), 400, 0, true, exitId);
        assertTrue(a.ok && b.ok, "public exit control");
        assertEq(a.delivered, 400);
        _assertSame(a, b);
    }

    /// The exit-id refusal is reachable and identical: a second settle of a paid id, whatever it
    /// carries, pays nothing on either clone.
    function test_controls_paidExitIdIsRefusedOnBoth() public {
        _payOnBoth(PAID);
        Outcome memory a = _settle(portal, true, address(0xCAFE), 7, 1, true, PAID);
        Outcome memory b = _settle(twin, true, address(0xCAFE), 7, 1, true, PAID);
        assertEq(a.revertData, abi.encodeWithSelector(ProcessorPortalImpl.ExitAlreadyPaid.selector, PAID));
        assertEq(a.delivered + a.messages, 0);
        _assertSame(a, b);
    }

    /// Bounds put each range edge (0, P, 2^128) and every vault mode within reach.
    function testFuzz_bridge_sameOutcome(Spend memory s, bool otherToken, uint8 mode, uint256 delta, bool paused)
        public
    {
        s.nullifier = bound(s.nullifier, 0, P);
        s.change = bound(s.change, 0, P);
        s.amount = bound(s.amount, 0, 1 << 128);
        s.secretHash = bytes32(bound(uint256(s.secretHash), 0, P));
        s.tokenId = uint160(address(otherToken ? other : token));
        MockPoolVault.Mode m = MockPoolVault.Mode(bound(mode, 0, uint8(type(MockPoolVault.Mode).max)));
        delta = bound(delta, 1, 3);
        vault.setMode(m, delta);
        twinVault.setMode(m, delta);
        _pause(paused);

        _assertSame(_bridge(portal, s), _bridge(twin, s));
    }

    function testFuzz_settle_sameOutcome(
        bool ragequit,
        bool toSelf,
        address payee,
        uint256 amount,
        uint256 label,
        uint256 donation,
        bool paused,
        bool cosigned,
        bool paidId
    ) public {
        vm.assume(payee != address(portal) && payee != address(twin));
        bytes32 exitId = paidId ? PAID : _freshExitId();
        if (paidId) _payOnBoth(PAID);
        amount = bound(amount, 0, SEED + 2);
        label = bound(label, 0, P);
        donation = bound(donation, 0, 2);
        token.mint(address(portal), donation);
        token.mint(address(twin), donation);
        _pause(paused);

        Outcome memory a = _settle(portal, ragequit, toSelf ? address(portal) : payee, amount, label, cosigned, exitId);
        Outcome memory b = _settle(twin, ragequit, toSelf ? address(twin) : payee, amount, label, cosigned, exitId);
        bytes memory unregistered =
            abi.encodeWithSelector(ProcessorPortalImpl.UnregisteredSigner.selector, vm.addr(STRANGER_KEY));
        if (!cosigned && keccak256(a.revertData) == keccak256(unregistered)) {
            assertEq(b.revertData, abi.encodeWithSelector(ProcessorPortalImpl.CosignRejected.selector));
            a.revertData = b.revertData;
        }
        _assertSame(a, b);
    }

    /// The refusal branch is reachable: a valid settle refused only for its signer.
    function test_controls_unregisteredSignerIsRefusedOnBoth() public {
        bytes32 exitId = _freshExitId();
        Outcome memory a = _settle(portal, false, address(0xBEEF), 400, 0, false, exitId);
        Outcome memory b = _settle(twin, false, address(0xBEEF), 400, 0, false, exitId);
        assertEq(
            a.revertData, abi.encodeWithSelector(ProcessorPortalImpl.UnregisteredSigner.selector, vm.addr(STRANGER_KEY))
        );
        assertEq(b.revertData, abi.encodeWithSelector(ProcessorPortalImpl.CosignRejected.selector));
        assertEq(a.paid + b.paid + a.delivered + b.delivered + a.messages + b.messages, 0);
        assertFalse(portal.exitPaid(exitId) || twin.exitPaid(exitId), "a refused settle marked its exit id");
    }

    function test_controls_sweepAndSweepNativeSucceedOnBoth() public {
        other.mint(address(portal), 10);
        other.mint(address(twin), 10);
        vm.deal(address(portal), 10);
        vm.deal(address(twin), 10);
        Outcome memory a = _sweep(portal, GUARDIAN, false, address(other), address(0x5EE9), 4);
        Outcome memory b = _sweep(twin, GUARDIAN, false, address(other), address(0x5EE9), 4);
        assertTrue(a.ok && b.ok, "sweep control");
        assertEq(a.delivered, 4);
        _assertSame(a, b);
        a = _sweep(portal, GUARDIAN, true, address(0), address(0x5EE9), 3);
        b = _sweep(twin, GUARDIAN, true, address(0), address(0x5EE9), 3);
        assertTrue(a.ok && b.ok, "sweepNative control");
        assertEq(a.delivered, 3);
        _assertSame(a, b);
    }

    /// Any caller, the clone's own token or a stray, ether, any recipient and amount, either pause state.
    function testFuzz_sweep_sameOutcome(
        bool guardian,
        address caller,
        bool own,
        bool native,
        bool toSelf,
        address to,
        uint256 amount,
        bool paused
    ) public {
        vm.assume(to != address(portal) && to != address(twin));
        // Within what each clone holds: a token's insufficient-balance error names its holder, which differs.
        amount = bound(amount, 0, 10);
        other.mint(address(portal), 10);
        other.mint(address(twin), 10);
        vm.deal(address(portal), 10);
        vm.deal(address(twin), 10);
        _pause(paused);
        address who = guardian ? GUARDIAN : caller;
        address asset = own ? address(token) : address(other);
        _assertSame(
            _sweep(portal, who, native, asset, toSelf ? address(portal) : to, amount),
            _sweep(twin, who, native, asset, toSelf ? address(twin) : to, amount)
        );
    }

    function _sweep(ProcessorPortalImpl on, address caller, bool native, address asset, address to, uint256 amount)
        internal
        returns (Outcome memory o)
    {
        uint256 before = native ? to.balance : other.balanceOf(to);
        vm.prank(caller);
        (o.ok, o.revertData) = native
            ? address(on).call(abi.encodeCall(ProcessorPortalImpl.sweepNative, (to, amount)))
            : address(on).call(abi.encodeCall(ProcessorPortalImpl.sweep, (asset, to, amount)));
        o.delivered = (native ? to.balance : other.balanceOf(to)) - before;
        _record(on, o);
    }

    function _bridge(ProcessorPortalImpl on, Spend memory s) internal returns (Outcome memory o) {
        IPrivacyPoolVault.TransactProof memory proof;
        uint256 context = _context(address(on), abi.encode(BridgeMessageV1.PP_BRIDGE_DATA_V1, s.secretHash), _notes());
        proof.pubSignals = _signals(s.nullifier, s.change, s.amount, s.tokenId, context);
        uint256 sent = inbox.sent();
        (o.ok, o.revertData) =
            address(on).call(abi.encodeCall(ProcessorPortalImpl.bridgeFromPool, (proof, _notes(), s.secretHash)));
        // A success returns the Inbox key, which hashes the content: the one thing meant to differ.
        if (o.ok) delete o.revertData;
        o.messages = inbox.sent() - sent;
        _record(on, o);
    }

    /// A 1-unit exit `exitId` paid on both clones, so a later settle of it meets the exit-id check.
    function _payOnBoth(bytes32 exitId) internal {
        assertTrue(
            _settle(portal, false, address(0xBEEF), 1, 0, true, exitId).ok
                && _settle(twin, false, address(0xBEEF), 1, 0, true, exitId).ok,
            "paid-id seed"
        );
    }

    function _settle(
        ProcessorPortalImpl on,
        bool ragequit,
        address payee,
        uint256 amount,
        uint256 label,
        bool cosigned,
        bytes32 exitId
    ) internal returns (Outcome memory o) {
        bytes32 last = keccak256(abi.encode(outbox.lastMsg()));
        uint256 before = token.balanceOf(payee);
        SvmStandIn(address(SVM)).set(cosigned);
        bytes memory preimage = ragequit ? _ragequitPreimage(payee, amount, label) : _exitPreimage(payee, amount);
        CosignV2.Cosign memory cosign =
            _cosign(cosigned ? ENCLAVE_KEY : STRANGER_KEY, address(on), preimage, exitId, 1, cosigning.archive1);
        bytes memory data = ragequit
            ? abi.encodeCall(
                ProcessorPortalImpl.settleRagequit,
                (payee, amount, label, Epoch.wrap(1), 1, 0, new bytes32[](0), cosign)
            )
            : abi.encodeCall(
                ProcessorPortalImpl.settlePublicExit, (payee, amount, Epoch.wrap(1), 1, 0, new bytes32[](0), cosign)
            );
        (o.ok, o.revertData) = address(on).call(data);
        // The fake Outbox keeps the last message consumed, and each clone consumes as its own recipient.
        o.messages = keccak256(abi.encode(outbox.lastMsg())) == last ? 0 : 1;
        o.delivered = token.balanceOf(payee) - before;
        _record(on, o);
    }

    function _record(ProcessorPortalImpl on, Outcome memory o) internal view {
        o.held = token.balanceOf(address(on));
        o.gross = on.grossAccepted();
        o.paid = on.totalPaid();
    }

    function _assertSame(Outcome memory a, Outcome memory b) internal pure {
        assertEq(a.ok, b.ok, "success");
        assertEq(a.revertData, b.revertData, "revert data");
        assertEq(a.held, b.held, "held");
        assertEq(a.gross, b.gross, "grossAccepted");
        assertEq(a.paid, b.paid, "totalPaid");
        assertEq(a.delivered, b.delivered, "delivered");
        assertEq(a.messages, b.messages, "messages");
    }

    function _pause(bool paused) internal {
        vm.prank(GUARDIAN);
        factory.setEntriesPaused(paused);
    }
}
