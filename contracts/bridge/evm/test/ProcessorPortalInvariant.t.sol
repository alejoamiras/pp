// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {Outbox} from "@aztec/core/messagebridge/Outbox.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Errors} from "@aztec/core/libraries/Errors.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";
import {ReentrancyGuardTransient} from "@oz/utils/ReentrancyGuardTransient.sol";

import {PortalFactory} from "../src/PortalFactory.sol";
import {ProcessorPortalImpl} from "../src/ProcessorPortalImpl.sol";
import {IPrivacyPoolVault} from "../src/interfaces/IPrivacyPoolVault.sol";
import {BridgeMessageV1} from "../src/libraries/BridgeMessageV1.sol";
import {CapturingInbox, FakeRegistry, FakeRollup} from "./mocks/AztecFakes.sol";
import {MockPoolVault} from "./mocks/MockPoolVault.sol";
import {PlainERC20} from "./mocks/MetadataERC20s.sol";
import {DoubleEntryERC20} from "./mocks/SweepAssets.sol";
import {StubTeeRegistry} from "./mocks/StubTeeRegistry.sol";
import {ITeeRegistry} from "../src/tee/ITeeRegistry.sol";
import {Cosigner} from "./helpers/Cosigner.sol";

/// Two clones on Aztec's real Outbox, with the handler as the rollup. The walk bridges through every
/// vault mode, donates, flips the entry pause, settles honest exits, settles exits under forged roots,
/// replays settled tickets, publishes a paid exit's message again at a fresh leaf and settles it under
/// the same exit id, sends strays and ether to the clones and sweeps them. Clone 1's token has a
/// second address that moves the same balance, which the walk also tries to sweep. Each forged root goes into a fresh epoch, so it never overwrites an
/// honest one: a rollup that could do that is Aztec's trust boundary, not the portal's.
///
/// Every property is checked on real balances, per payee. Each invariant function is its own campaign
/// over the same walk. Each run appends its counts in `afterInvariant`, and `scripts/check-invariant.sh`
/// requires the totals of Outbox-refused replays, landed forged payouts, reserve hits, guard hits, landed
/// sweeps, landed ether sweeps, refused sweeps of the clone's own token, `UnderlyingMoved` refusals,
/// refused sweep callers and `ExitAlreadyPaid` refusals to be non-zero, so a walk that never reaches a
/// property cannot pass for one that holds it.
contract ProcessorPortalInvariantTest is Test {
    string internal constant STATS_DIR = "out/invariant-stats";
    string internal constant STATS = "out/invariant-stats/ProcessorPortalInvariant.csv";
    /// Lets a gate give each invocation its own file, so concurrent runs cannot lend each other counts.
    string internal constant STATS_ENV = "PORTAL_INVARIANT_STATS";

    PortalHandler internal handler;

    function setUp() public {
        handler = new PortalHandler();
        targetContract(address(handler));
        bytes4[] memory actions = new bytes4[](9);
        actions[0] = PortalHandler.bridge.selector;
        actions[1] = PortalHandler.donate.selector;
        actions[2] = PortalHandler.flipPause.selector;
        actions[3] = PortalHandler.settleHonest.selector;
        actions[4] = PortalHandler.settleForged.selector;
        actions[5] = PortalHandler.replay.selector;
        actions[6] = PortalHandler.strayIn.selector;
        actions[7] = PortalHandler.sweep.selector;
        actions[8] = PortalHandler.resettle.selector;
        targetSelector(StdInvariant.FuzzSelector({addr: address(handler), selectors: actions}));
    }

    function invariant_portalNeverPaysMoreThanItAccepted() public view {
        for (uint256 i; i < 2; ++i) {
            ProcessorPortalImpl p = handler.clone(i);
            PlainERC20 t = handler.token(i);
            uint256 gross = p.grossAccepted();
            uint256 paid = p.totalPaid();
            assertLe(paid, gross, "paid past accepted");
            assertEq(t.balanceOf(address(p)), gross - paid + handler.donated(i), "holdings drifted");
            assertEq(handler.receivedBy(i), paid, "payees and totalPaid disagree");
            for (uint256 k; k < 3; ++k) {
                assertEq(t.balanceOf(handler.payee(k)), handler.owed(i, k), "a payout reached the wrong payee");
            }
            assertEq(handler.stray().balanceOf(address(p)), handler.strayReceived(i) - handler.straySwept(i), "strays drifted");
            assertEq(address(p).balance, handler.etherReceived(i) - handler.etherSwept(i), "ether drifted");
            assertLe(
                handler.receivedBy(i),
                handler.VAULT_START() - t.balanceOf(address(handler.vault())),
                "payees received more than the vault paid in"
            );
        }
        assertEq(handler.inbox().sent(), 2 + handler.bridges(), "messages and successful bridges disagree");
        assertEq(handler.doublePaid(), 0, "a ticket paid twice");
        assertEq(handler.honestRefusedUnexpectedly(), 0, "an honest exit was refused other than for a drained reserve");
        assertEq(handler.reentryNotGuarded(), 0, "a reentrant settle got past the guard");
        assertEq(handler.sweepMovedUnderlying(), 0, "a sweep moved a clone's own token");
        assertEq(handler.sweptByStranger(), 0, "a stranger swept");
    }

    /// Every exit id the walk settled with, paid or refused, paid at most once, and the clone's
    /// `exitPaid` holds exactly the ids that paid.
    function invariant_eachExitIdPaysAtMostOnce() public view {
        uint256 n = handler.exitsUsed();
        for (uint256 j; j < n; ++j) {
            (uint8 i, bytes32 exitId) = handler.exitUsed(j);
            uint256 payments = handler.payments(exitId);
            assertLe(payments, 1, "an exit id paid twice");
            assertEq(handler.clone(i).exitPaid(exitId), payments == 1, "exitPaid and the payments disagree");
        }
        assertEq(handler.repeatRefusedOtherwise(), 0, "a repeated exit id met another refusal");
    }

    function afterInvariant() external {
        vm.createDir(STATS_DIR, true);
        vm.writeLine(vm.envOr(STATS_ENV, STATS), handler.statsLine());
    }
}

contract PortalHandler is Cosigner {
    uint256 internal constant P = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    bytes32 internal constant HUB = bytes32(uint256(0x4B));
    uint256 internal constant VERSION = 4242;
    address internal constant GUARDIAN = address(0x6A2D);
    address internal constant ROLLUP = address(0x7011);
    address internal constant SWEEP_TO = address(0x5EE9);
    bytes32 internal constant SECRET_HASH = bytes32(uint256(0x5EC2E7));
    /// Bridges move an eighth to a half of it and forged exits up to twice it, so forged payouts
    /// outrun the reserve within a run.
    uint256 internal constant SCALE = 1_000_000;
    uint256 public constant VAULT_START = 1 << 128;

    struct Ticket {
        uint8 clone;
        bool ragequit;
        uint8 payee;
        uint256 amount;
        uint256 label;
        Epoch epoch;
        bytes32 exitId;
    }

    struct UsedExit {
        uint8 clone;
        bytes32 exitId;
    }

    CapturingInbox public inbox;
    Outbox public outbox;
    MockPoolVault public vault;
    PortalFactory public factory;
    PlainERC20[2] internal tokens;
    ProcessorPortalImpl[2] internal clones;
    address[3] internal payees = [address(0xA11CE), address(0xB0B), address(0xCA401)];
    Ticket[] internal tickets;
    UsedExit[] public exitUsed;
    mapping(bytes32 exitId => uint256) public payments;

    PlainERC20 public stray;
    uint256[2] public donated;
    uint256[2] public strayReceived;
    uint256[2] public straySwept;
    uint256[2] public etherReceived;
    uint256[2] public etherSwept;
    uint256[2] internal honestPaid;
    uint256[3][2] public owed;
    uint256 internal nullifiers;
    uint256 internal epochs;

    uint256 public bridges;
    uint256 public doublePaid;
    uint256 public honestRefusedUnexpectedly;
    uint256 public reentryNotGuarded;
    uint256 public sweepMovedUnderlying;
    uint256 public sweptByStranger;
    uint256 public repeatRefusedOtherwise;
    uint256 internal calls;
    uint256 internal reverts;
    uint256 internal replays;
    uint256 internal forgedLanded;
    uint256 internal reserveHits;
    uint256 internal guardHits;
    uint256 internal sweepsLanded;
    uint256 internal nativeSweepsLanded;
    uint256 internal underlyingRefused;
    uint256 internal underlyingMoved;
    uint256 internal callersRefused;
    uint256 internal nativeCallersRefused;
    uint256 internal repeatsRefused;

    constructor() {
        inbox = new CapturingInbox();
        outbox = new Outbox(ROLLUP, VERSION);
        IRegistry registry =
            IRegistry(address(new FakeRegistry(address(new FakeRollup(address(inbox), address(outbox))))));
        vault = new MockPoolVault();
        StubTeeRegistry tee = new StubTeeRegistry();
        tee.register(vm.addr(ENCLAVE_KEY));
        factory =
            new PortalFactory(registry, HUB, IPrivacyPoolVault(address(vault)), ITeeRegistry(address(tee)), GUARDIAN);
        for (uint256 i; i < 2; ++i) {
            tokens[i] = i == 0 ? new PlainERC20("A", "A") : new DoubleEntryERC20();
            tokens[i].mint(address(vault), VAULT_START);
            clones[i] = ProcessorPortalImpl(factory.createPortal(address(tokens[i])));
        }
        _bindCosigner(clones[0]);
        PlainERC20 other = new PlainERC20("Stray", "STR");
        other.mint(address(vault), VAULT_START);
        vault.setOtherToken(other);
        // Sent to the clones and swept; never anything the vault pays.
        stray = new PlainERC20("Swept", "SWP");
        vault.setReentry(
            abi.encodeCall(
                ProcessorPortalImpl.settlePublicExit,
                (payees[0], 1, Epoch.wrap(0), 1, 0, new bytes32[](1), _exitCosign(address(clones[0]), payees[0], 1))
            )
        );
        vm.prank(GUARDIAN);
        factory.setEntriesPaused(false);
    }

    /// One call in four runs a failing vault mode.
    function bridge(uint256 seed, uint256 amount, uint256 modeSeed) external {
        calls++;
        uint256 i = seed % 2;
        amount = bound(amount, SCALE / 8, SCALE / 2);
        MockPoolVault.Mode m =
            modeSeed % 4 == 0 ? MockPoolVault.Mode(1 + (modeSeed / 4) % 6) : MockPoolVault.Mode.Honest;
        vault.setMode(m, 1);
        IPrivacyPoolVault.TransactProof memory proof;
        uint256 n = ++nullifiers;
        uint256 context = vault.contextOf(
            IPrivacyPoolVault.TransactParams(
                address(clones[i]), abi.encode(BridgeMessageV1.PP_BRIDGE_DATA_V1, SECRET_HASH)
            ),
            _notes()
        );
        proof.pubSignals = _signals(n, n + 1, amount, uint160(address(tokens[i])), context);
        try clones[i].bridgeFromPool(proof, _notes(), SECRET_HASH) {
            bridges++;
            if (m == MockPoolVault.Mode.Reenter) reentryNotGuarded++;
        } catch (bytes memory err) {
            reverts++;
            bytes4 sel = bytes4(err);
            if (m == MockPoolVault.Mode.Reenter) {
                if (sel == ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector) guardHits++;
                else if (sel != ProcessorPortalImpl.EntriesPaused.selector) reentryNotGuarded++;
            }
        }
        vault.setMode(MockPoolVault.Mode.Honest, 0);
    }

    function donate(uint256 seed, uint256 amount) external {
        calls++;
        uint256 i = seed % 2;
        amount = bound(amount, 0, 1000);
        tokens[i].mint(address(clones[i]), amount);
        donated[i] += amount;
    }

    function flipPause(bool paused) external {
        calls++;
        vm.prank(GUARDIAN);
        factory.setEntriesPaused(paused);
    }

    /// An exit the hub would really emit: backed by bridged funds that no honest exit has taken yet.
    function settleHonest(uint256 seed, uint256 payeeSeed, uint256 amount, bool ragequit, uint256 label) external {
        calls++;
        uint256 i = seed % 2;
        uint256 claimable = clones[i].grossAccepted() - honestPaid[i];
        if (claimable == 0) return;
        amount = bound(amount, 1, claimable);
        uint256 k = payeeSeed % 3;
        uint256 outstanding = clones[i].grossAccepted() - clones[i].totalPaid();
        (bool ok, bytes memory err) = _publishAndSettle(i, ragequit, k, amount, label);
        if (ok) {
            honestPaid[i] += amount;
            owed[i][k] += amount;
        } else {
            reverts++;
            // Only forged payouts can leave less than an honest exit is owed, and only the reserve check
            // may then refuse it, for exactly that shortfall.
            bytes memory shortfall =
                abi.encodeWithSelector(ProcessorPortalImpl.ExceedsReserve.selector, outstanding, amount);
            if (amount > outstanding && keccak256(err) == keccak256(shortfall)) reserveHits++;
            else honestRefusedUnexpectedly++;
        }
    }

    /// An exit no bridge backs, under a root the handler forges as the rollup.
    function settleForged(uint256 seed, uint256 payeeSeed, uint256 amount, bool ragequit, uint256 label) external {
        calls++;
        uint256 i = seed % 2;
        amount = bound(amount, 1, 2 * SCALE);
        uint256 k = payeeSeed % 3;
        (bool ok, bytes memory err) = _publishAndSettle(i, ragequit, k, amount, label);
        if (ok) {
            forgedLanded++;
            owed[i][k] += amount;
        } else {
            reverts++;
            if (bytes4(err) == ProcessorPortalImpl.ExceedsReserve.selector) reserveHits++;
        }
    }

    function replay(uint256 seed) external {
        calls++;
        if (tickets.length == 0) return;
        Ticket memory t = tickets[seed % tickets.length];
        (bool ok, bytes memory err) = _settle(t);
        if (ok) {
            doublePaid++;
            payments[t.exitId]++;
            owed[t.clone][t.payee] += t.amount;
        } else {
            reverts++;
            // A drained reserve refuses first; only the Outbox's own refusal shows the ticket is spent.
            if (bytes4(err) == Errors.Outbox__AlreadyNullified.selector) replays++;
        }
    }

    /// A paid exit's message published again at a fresh leaf, as a forger emitting copies of an honest
    /// exit would, and settled under the paid exit's id with a valid co-signature. Only a drained
    /// reserve, checked first, or the exit id may refuse it.
    function resettle(uint256 seed) external {
        calls++;
        if (tickets.length == 0) return;
        Ticket memory t = tickets[seed % tickets.length];
        uint256 outstanding = clones[t.clone].grossAccepted() - clones[t.clone].totalPaid();
        t.epoch = _publish(t);
        (bool ok, bytes memory err) = _settle(t);
        if (ok) {
            payments[t.exitId]++;
            owed[t.clone][t.payee] += t.amount;
            return;
        }
        reverts++;
        bytes memory expected = t.amount > outstanding
            ? abi.encodeWithSelector(ProcessorPortalImpl.ExceedsReserve.selector, outstanding, t.amount)
            : abi.encodeWithSelector(ProcessorPortalImpl.ExitAlreadyPaid.selector, t.exitId);
        if (keccak256(err) != keccak256(expected)) repeatRefusedOtherwise++;
        else if (t.amount <= outstanding) repeatsRefused++;
    }

    /// A stray ERC-20 or forced ether lands on a clone.
    function strayIn(uint256 seed, uint256 amount, bool native) external {
        calls++;
        uint256 i = seed % 2;
        amount = bound(amount, 1, 1000);
        address c = address(clones[i]);
        if (native) {
            vm.deal(c, c.balance + amount);
            etherReceived[i] += amount;
        } else {
            stray.mint(c, amount);
            strayReceived[i] += amount;
        }
    }

    /// The guardian sweeps a stray, ether, the clone's own token or, on clone 1, its token's second
    /// address; or a stranger tries any of them.
    function sweep(uint256 seed, uint256 choice, uint256 amount, address stranger) external {
        calls++;
        uint256 i = seed % 2;
        ProcessorPortalImpl c = clones[i];
        uint256 pick = choice % 5;
        address asset = pick == 1 ? address(tokens[i]) : address(stray);
        if (pick == 2) {
            uint256 reserve = tokens[1].balanceOf(address(clones[1]));
            if (reserve == 0) return;
            (i, c, asset) = (1, clones[1], DoubleEntryERC20(address(tokens[1])).LEGACY());
            amount = bound(amount, 1, reserve);
        } else {
            amount = bound(amount, 1, 1000);
        }
        bool native = pick == 4 || (pick == 3 && choice % 2 == 0);
        address caller = pick == 3 && stranger != GUARDIAN ? stranger : GUARDIAN;
        uint256 held = tokens[i].balanceOf(address(c));
        vm.prank(caller);
        (bool ok, bytes memory err) = native
            ? address(c).call(abi.encodeCall(ProcessorPortalImpl.sweepNative, (SWEEP_TO, amount)))
            : address(c).call(abi.encodeCall(ProcessorPortalImpl.sweep, (asset, SWEEP_TO, amount)));
        if (tokens[i].balanceOf(address(c)) != held) sweepMovedUnderlying++;
        if (ok) {
            sweepsLanded++;
            if (caller != GUARDIAN) sweptByStranger++;
            if (native) {
                etherSwept[i] += amount;
                nativeSweepsLanded++;
            } else {
                straySwept[i] += amount;
            }
            return;
        }
        reverts++;
        bytes4 sel = bytes4(err);
        if (sel == ProcessorPortalImpl.UnderlyingNotSweepable.selector) underlyingRefused++;
        else if (sel == ProcessorPortalImpl.UnderlyingMoved.selector) underlyingMoved++;
        else if (sel == ProcessorPortalImpl.NotGuardian.selector && native) nativeCallersRefused++;
        else if (sel == ProcessorPortalImpl.NotGuardian.selector) callersRefused++;
    }

    function clone(uint256 i) external view returns (ProcessorPortalImpl) {
        return clones[i];
    }

    function token(uint256 i) external view returns (PlainERC20) {
        return tokens[i];
    }

    function payee(uint256 k) external view returns (address) {
        return payees[k];
    }

    function exitsUsed() external view returns (uint256) {
        return exitUsed.length;
    }

    function receivedBy(uint256 i) external view returns (uint256 sum) {
        for (uint256 k; k < 3; ++k) {
            sum += tokens[i].balanceOf(payees[k]);
        }
    }

    /// `replays,forgedLanded,reserveHits,guardHits,calls,reverts,sweepsLanded,underlyingRefused,underlyingMoved,
    /// callersRefused,nativeSweepsLanded,nativeCallersRefused,repeatsRefused`, one line per run.
    function statsLine() external view returns (string memory) {
        return string.concat(
            vm.toString(replays),
            ",",
            vm.toString(forgedLanded),
            ",",
            vm.toString(reserveHits),
            ",",
            vm.toString(guardHits),
            ",",
            vm.toString(calls),
            ",",
            vm.toString(reverts),
            ",",
            vm.toString(sweepsLanded),
            ",",
            vm.toString(underlyingRefused),
            ",",
            vm.toString(underlyingMoved),
            ",",
            vm.toString(callersRefused),
            ",",
            vm.toString(nativeSweepsLanded),
            ",",
            vm.toString(nativeCallersRefused),
            ",",
            vm.toString(repeatsRefused)
        );
    }

    /// Settles a fresh exit for clone `i` at a fresh leaf, and records the ticket if it paid.
    function _publishAndSettle(uint256 i, bool ragequit, uint256 k, uint256 amount, uint256 label)
        internal
        returns (bool ok, bytes memory err)
    {
        label = ragequit ? bound(label, 1, P - 1) : 0;
        Ticket memory t = Ticket(uint8(i), ragequit, uint8(k), amount, label, Epoch.wrap(0), _freshExitId());
        t.epoch = _publish(t);
        exitUsed.push(UsedExit(t.clone, t.exitId));
        (ok, err) = _settle(t);
        if (ok) {
            tickets.push(t);
            payments[t.exitId]++;
        }
    }

    /// Publishes a one-message tree holding `t`'s message in a fresh epoch, and returns that epoch.
    function _publish(Ticket memory t) internal returns (Epoch epoch) {
        bytes memory preimage = t.ragequit
            ? BridgeMessageV1.ragequitContentPreimage(payees[t.payee], t.amount, t.label)
            : BridgeMessageV1.exitContentPreimage(payees[t.payee], t.amount);
        bytes32 leaf = Hash.sha256ToField(
            DataStructures.L2ToL1Msg({
                sender: DataStructures.L2Actor(HUB, VERSION),
                recipient: DataStructures.L1Actor(address(clones[t.clone]), block.chainid),
                content: Hash.sha256ToField(preimage)
            })
        );
        bytes32 root = Hash.sha256ToField(bytes.concat(leaf, bytes32(0)));
        epoch = Epoch.wrap(++epochs);
        vm.prank(ROLLUP);
        outbox.insert(epoch, 1, root);
    }

    /// Every exit is co-signed, forged or not: the enclave is not what this campaign tests.
    function _settle(Ticket memory t) internal returns (bool, bytes memory) {
        bytes32[] memory path = new bytes32[](1);
        address on = address(clones[t.clone]);
        address to = payees[t.payee];
        return on.call(
            t.ragequit
                ? abi.encodeCall(
                    ProcessorPortalImpl.settleRagequit,
                    (to, t.amount, t.label, t.epoch, 1, 0, path, _ragequitCosign(on, to, t.amount, t.label, t.exitId))
                )
                : abi.encodeCall(
                    ProcessorPortalImpl.settlePublicExit,
                    (to, t.amount, t.epoch, 1, 0, path, _exitCosign(on, to, t.amount, t.exitId))
                )
        );
    }

    function _notes() internal pure returns (IPrivacyPoolVault.NoteData[] memory notes) {
        notes = new IPrivacyPoolVault.NoteData[](1);
        notes[0] = IPrivacyPoolVault.NoteData(bytes32(uint256(7)), hex"c0ffee");
    }

    function _signals(uint256 nullifier, uint256 change, uint256 amount, uint256 tokenId, uint256 context)
        internal
        pure
        returns (uint256[][] memory s)
    {
        s = new uint256[][](8);
        for (uint256 i; i < 8; ++i) {
            s[i] = new uint256[](1);
        }
        s[0][0] = nullifier;
        s[1][0] = change;
        s[5][0] = amount;
        s[6][0] = tokenId;
        s[7][0] = context;
    }
}
