// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Clones} from "@oz/proxy/Clones.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {ReentrancyGuardTransient} from "@oz/utils/ReentrancyGuardTransient.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";

import {ProcessorPortalImpl} from "../src/ProcessorPortalImpl.sol";
import {IPrivacyPoolVault} from "../src/interfaces/IPrivacyPoolVault.sol";
import {ITeeRegistry} from "../src/tee/ITeeRegistry.sol";
import {PortalFixture} from "./helpers/PortalFixture.sol";
import {PlainERC20} from "./mocks/MetadataERC20s.sol";
import {DoubleEntryERC20, EtherRecipient, HookedERC20} from "./mocks/SweepAssets.sol";

/// The portal without the sweep's balance check, for the canary: what the check refuses would drain.
contract UncheckedSweepPortal is ProcessorPortalImpl {
    constructor(IRegistry registry, bytes32 l2Hub, IPrivacyPoolVault pool, ITeeRegistry teeRegistry)
        ProcessorPortalImpl(registry, l2Hub, pool, teeRegistry)
    {}

    function sweepWithoutCheck(address asset, address to, uint256 amount) external {
        IERC20(asset).transfer(to, amount);
    }
}

/// The guardian's sweep of strays and forced ether: who may call it, what it refuses, and that no
/// success moves the clone's own token or its counters, whatever the stray's or recipient's code does.
contract ProcessorPortalSweepTest is PortalFixture {
    address internal constant TO = address(0x5EE9);
    address internal constant PAYEE = address(0xBEEF);
    uint256 internal constant RESERVE = 10_000;

    PlainERC20 internal stray;

    function setUp() public {
        _deploy();
        _bridge(portal, RESERVE);
        stray = new PlainERC20("Stray", "STR");
        stray.mint(address(portal), 100);
    }

    function test_sweep_strayInPartThenInFull() public {
        vm.expectEmit(address(portal));
        emit ProcessorPortalImpl.Swept(address(stray), TO, 40);
        vm.prank(GUARDIAN);
        portal.sweep(address(stray), TO, 40);
        assertEq(stray.balanceOf(TO), 40);
        assertEq(stray.balanceOf(address(portal)), 60);

        vm.prank(GUARDIAN);
        portal.sweep(address(stray), TO, 60);
        assertEq(stray.balanceOf(TO), 100);
        assertEq(stray.balanceOf(address(portal)), 0);
        _assertReserveUntouched(portal, RESERVE, 0);
    }

    function test_sweepNative_forcedEther() public {
        vm.deal(address(portal), 1 ether);
        vm.expectEmit(address(portal));
        emit ProcessorPortalImpl.Swept(address(0), TO, 0.4 ether);
        vm.prank(GUARDIAN);
        portal.sweepNative(TO, 0.4 ether);
        assertEq(TO.balance, 0.4 ether);
        assertEq(address(portal).balance, 0.6 ether);
        _assertReserveUntouched(portal, RESERVE, 0);
    }

    function test_sweep_onlyTheCurrentOwner() public {
        _expectSweepRefused(address(0xBAD), address(stray), TO, 1, _err(ProcessorPortalImpl.NotGuardian.selector));
        address next = address(0x6E37);
        vm.prank(GUARDIAN);
        Ownable2StepLike(address(factory)).transferOwnership(next);
        // A pending owner holds no power; the old one keeps it until the handoff completes.
        _expectSweepRefused(next, address(stray), TO, 1, _err(ProcessorPortalImpl.NotGuardian.selector));
        _expectNativeRefused(next, TO, 1, _err(ProcessorPortalImpl.NotGuardian.selector));
        vm.prank(GUARDIAN);
        portal.sweep(address(stray), TO, 1);
        vm.prank(next);
        Ownable2StepLike(address(factory)).acceptOwnership();
        _expectSweepRefused(GUARDIAN, address(stray), TO, 1, _err(ProcessorPortalImpl.NotGuardian.selector));
        vm.prank(next);
        portal.sweep(address(stray), TO, 1);
        assertEq(stray.balanceOf(TO), 2);
    }

    function test_sweep_refusals_moveNothing() public {
        vm.deal(address(portal), 1 ether);
        _expectSweepRefused(GUARDIAN, address(token), TO, 1, _err(ProcessorPortalImpl.UnderlyingNotSweepable.selector));
        _expectSweepRefused(GUARDIAN, address(stray), address(0), 1, _err(ProcessorPortalImpl.BadRecipient.selector));
        _expectSweepRefused(GUARDIAN, address(stray), address(portal), 1, _err(ProcessorPortalImpl.BadRecipient.selector));
        _expectSweepRefused(GUARDIAN, address(stray), TO, 0, _err(ProcessorPortalImpl.ZeroAmount.selector));
        _expectSweepRefused(GUARDIAN, address(token), TO, 0, _err(ProcessorPortalImpl.ZeroAmount.selector));
        _expectNativeRefused(address(0xBAD), TO, 1, _err(ProcessorPortalImpl.NotGuardian.selector));
        _expectNativeRefused(GUARDIAN, address(0), 1, _err(ProcessorPortalImpl.BadRecipient.selector));
        _expectNativeRefused(GUARDIAN, address(portal), 1, _err(ProcessorPortalImpl.BadRecipient.selector));
        _expectNativeRefused(GUARDIAN, TO, 0, _err(ProcessorPortalImpl.ZeroAmount.selector));
        EtherRecipient refusing = new EtherRecipient();
        refusing.setRefuse(true);
        _expectNativeRefused(GUARDIAN, address(refusing), 1, _err(ProcessorPortalImpl.NativeTransferFailed.selector));

        ProcessorPortalImpl impl = ProcessorPortalImpl(factory.IMPLEMENTATION());
        stray.mint(address(impl), 5);
        vm.deal(address(impl), 5);
        vm.prank(GUARDIAN);
        vm.expectRevert(ProcessorPortalImpl.ImplementationOnly.selector);
        impl.sweep(address(stray), TO, 5);
        vm.prank(GUARDIAN);
        vm.expectRevert(ProcessorPortalImpl.ImplementationOnly.selector);
        impl.sweepNative(TO, 5);

        assertEq(stray.balanceOf(address(portal)), 100);
        assertEq(address(portal).balance, 1 ether);
        _assertReserveUntouched(portal, RESERVE, 0);
    }

    function test_sweep_inEitherPauseState() public {
        vm.deal(address(portal), 2);
        for (uint256 i; i < 2; ++i) {
            vm.prank(GUARDIAN);
            factory.setEntriesPaused(i == 1);
            vm.prank(GUARDIAN);
            portal.sweep(address(stray), TO, 1);
            vm.prank(GUARDIAN);
            portal.sweepNative(TO, 1);
        }
        assertEq(stray.balanceOf(TO), 2);
        assertEq(TO.balance, 2);
        assertTrue(factory.entriesPaused());
    }

    /// A stray that is a second address of the clone's own token moves the reserve when swept; the
    /// balance check refuses it, and the canary shows what it would otherwise have drained.
    function test_sweep_doubleEntry_refusedWhereUncheckedDrains() public {
        DoubleEntryERC20 primary = new DoubleEntryERC20();
        primary.mint(address(vault), 1 << 200);
        ProcessorPortalImpl p = ProcessorPortalImpl(factory.createPortal(address(primary)));
        _bridge(p, RESERVE);

        _expectSweepRefusedOn(p, GUARDIAN, primary.LEGACY(), TO, RESERVE, _err(ProcessorPortalImpl.UnderlyingMoved.selector));
        _assertReserveUntouched(p, RESERVE, 0);

        UncheckedSweepPortal uncheckedImpl =
            new UncheckedSweepPortal(registry, HUB, IPrivacyPoolVault(address(vault)), ITeeRegistry(address(tee)));
        address twin =
            Clones.cloneDeterministicWithImmutableArgs(address(uncheckedImpl), abi.encodePacked(address(primary)), bytes32(0));
        primary.mint(twin, RESERVE);
        UncheckedSweepPortal(twin).sweepWithoutCheck(primary.LEGACY(), TO, RESERVE);
        assertEq(primary.balanceOf(twin), 0, "canary: the unchecked sweep did not drain");
    }

    /// Every state-changing entry shares the clone's lock, so a stray's transfer hook or an ether
    /// recipient that calls back into the same clone is refused by the guard, and the sweep still lands.
    function test_sweep_callbacksIntoTheSameClone_hitTheGuard() public {
        bytes[5] memory entries = _entriesOn();
        for (uint256 i; i < entries.length; ++i) {
            HookedERC20 hooked = new HookedERC20();
            hooked.mint(address(portal), 10);
            hooked.arm(address(portal), entries[i]);
            vm.prank(GUARDIAN);
            portal.sweep(address(hooked), TO, 10);
            assertEq(hooked.hooks(), 1);
            assertFalse(hooked.lastOk(), "a callback got past the guard");
            assertEq(hooked.lastReturn(), _err(ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector));

            EtherRecipient recipient = new EtherRecipient();
            recipient.arm(address(portal), entries[i]);
            vm.deal(address(portal), 1);
            vm.prank(GUARDIAN);
            portal.sweepNative(address(recipient), 1);
            assertEq(recipient.received(), 1);
            assertFalse(recipient.lastOk(), "a callback got past the guard");
            assertEq(recipient.lastReturn(), _err(ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector));
        }
        _assertReserveUntouched(portal, RESERVE, 0);
    }

    /// A callback that donates the clone's own token moves its balance, so the sweep reverts with the
    /// donation and its own transfer: a hostile stray or recipient can only block its own sweep.
    function test_sweep_callbackThatDonatesTheOwnToken_revertsBoth() public {
        HookedERC20 hooked = new HookedERC20();
        hooked.mint(address(portal), 10);
        token.mint(address(hooked), 1);
        hooked.arm(address(token), abi.encodeCall(IERC20.transfer, (address(portal), 1)));
        _expectSweepRefused(GUARDIAN, address(hooked), TO, 10, _err(ProcessorPortalImpl.UnderlyingMoved.selector));
        assertEq(hooked.balanceOf(address(portal)), 10, "the stray left");
        assertEq(token.balanceOf(address(hooked)), 1, "the donation stayed");

        EtherRecipient recipient = new EtherRecipient();
        token.mint(address(recipient), 1);
        recipient.arm(address(token), abi.encodeCall(IERC20.transfer, (address(portal), 1)));
        vm.deal(address(portal), 1);
        _expectNativeRefused(GUARDIAN, address(recipient), 1, _err(ProcessorPortalImpl.UnderlyingMoved.selector));
        assertEq(address(portal).balance, 1, "the ether left");
        assertEq(token.balanceOf(address(recipient)), 1, "the donation stayed");
        _assertReserveUntouched(portal, RESERVE, 0);
    }

    /// A callback can act on another clone, as anyone may: there it follows that clone's own rules,
    /// and the swept clone's reserve and counters do not move.
    function test_sweep_callbacksIntoAnotherClone_followThatClonesRules() public {
        PlainERC20 tokenB = new PlainERC20("B", "B");
        tokenB.mint(address(vault), 1 << 200);
        ProcessorPortalImpl b = ProcessorPortalImpl(factory.createPortal(address(tokenB)));
        _bridge(b, RESERVE);
        bytes memory act = abi.encodeCall(this.actOnClone, (b));

        HookedERC20 hooked = new HookedERC20();
        hooked.mint(address(portal), 10);
        hooked.arm(address(this), act);
        vm.prank(GUARDIAN);
        portal.sweep(address(hooked), TO, 10);
        assertTrue(hooked.lastOk(), "the other clone refused an honest call");

        EtherRecipient recipient = new EtherRecipient();
        recipient.arm(address(this), act);
        vm.deal(address(portal), 1);
        vm.prank(GUARDIAN);
        portal.sweepNative(address(recipient), 1);
        assertTrue(recipient.lastOk(), "the other clone refused an honest call");

        _assertReserveUntouched(b, RESERVE + 2 * 500, 2 * 300);
        assertEq(tokenB.balanceOf(PAYEE), 2 * 300);
        _assertReserveUntouched(portal, RESERVE, 0);
    }

    /// The callback's two honest actions on clone `b`: settle an exit, then bridge into it.
    function actOnClone(ProcessorPortalImpl b) external {
        _settlePublicExit(b, PAYEE, 300);
        _bridge(b, 500);
    }

    function _entriesOn() internal returns (bytes[5] memory entries) {
        (IPrivacyPoolVault.TransactProof memory proof,) = _proof(portal, 1, SECRET_HASH);
        entries[0] = abi.encodeCall(
            ProcessorPortalImpl.settleRagequit,
            (
                PAYEE,
                1,
                0x1abe1,
                Epoch.wrap(1),
                1,
                0,
                new bytes32[](0),
                _ragequitCosign(address(portal), PAYEE, 1, 0x1abe1)
            )
        );
        entries[1] = abi.encodeCall(ProcessorPortalImpl.bridgeFromPool, (proof, _notes(), SECRET_HASH));
        entries[2] = abi.encodeCall(ProcessorPortalImpl.sweep, (address(stray), TO, 1));
        entries[3] = abi.encodeCall(ProcessorPortalImpl.sweepNative, (TO, 1));
        entries[4] =
            abi.encodeCall(
                ProcessorPortalImpl.settlePublicExit,
                (PAYEE, 1, Epoch.wrap(1), 1, 0, new bytes32[](0), _exitCosign(address(portal), PAYEE, 1))
            );
    }

    function _assertReserveUntouched(ProcessorPortalImpl p, uint256 gross, uint256 paid) internal view {
        assertEq(p.grossAccepted(), gross, "grossAccepted moved");
        assertEq(p.totalPaid(), paid, "totalPaid moved");
        assertEq(p.underlying().balanceOf(address(p)), gross - paid, "the reserve moved");
    }

    function _expectSweepRefused(address caller, address asset, address to, uint256 amount, bytes memory expected)
        internal
    {
        _expectSweepRefusedOn(portal, caller, asset, to, amount, expected);
    }

    function _expectSweepRefusedOn(
        ProcessorPortalImpl p,
        address caller,
        address asset,
        address to,
        uint256 amount,
        bytes memory expected
    ) internal {
        vm.prank(caller);
        (bool ok, bytes memory ret) = address(p).call(abi.encodeCall(ProcessorPortalImpl.sweep, (asset, to, amount)));
        assertFalse(ok, "sweep succeeded");
        assertEq(ret, expected);
    }

    function _expectNativeRefused(address caller, address to, uint256 amount, bytes memory expected) internal {
        vm.prank(caller);
        (bool ok, bytes memory ret) = address(portal).call(abi.encodeCall(ProcessorPortalImpl.sweepNative, (to, amount)));
        assertFalse(ok, "sweepNative succeeded");
        assertEq(ret, expected);
    }

    function _err(bytes4 selector) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(selector);
    }
}

interface Ownable2StepLike {
    function transferOwnership(address next) external;
    function acceptOwnership() external;
}
