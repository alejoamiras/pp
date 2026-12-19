// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {Clones} from "@oz/proxy/Clones.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";

import {PortalFactory} from "../src/PortalFactory.sol";
import {ProcessorPortalImpl} from "../src/ProcessorPortalImpl.sol";
import {IPrivacyPoolVault} from "../src/interfaces/IPrivacyPoolVault.sol";
import {BridgeMessageV1} from "../src/libraries/BridgeMessageV1.sol";
import {CosignV2} from "../src/libraries/CosignV2.sol";
import {ITeeRegistry} from "../src/tee/ITeeRegistry.sol";
import {ProcessorPortalHarness} from "./harness/ProcessorPortalHarness.sol";
import {CapturingInbox, CapturingOutbox, FakeRegistry, FakeRollup} from "./mocks/AztecFakes.sol";
import {PlainERC20} from "./mocks/MetadataERC20s.sol";
import {DoubleEntryERC20, EtherRecipient} from "./mocks/SweepAssets.sol";
import {SymbolicVault} from "./mocks/SymbolicVault.sol";
import {StubTeeRegistry} from "./mocks/StubTeeRegistry.sol";
import {standInForSvm} from "./mocks/SvmStandIn.sol";

/// SYMBOLIC checks for the processor portal (run with `halmos`, not forge): arguments are symbolic,
/// so each check proves its property over the whole input domain it assumes.
///
///   check_bridge_valid_accountsExactly — every wire-valid bridge succeeds (nothing bounds inflow but
///     the wire format), credits exactly `amount`, holds exactly `amount` more, and sends one Inbox
///     message carrying the wire-format preimage's hash
///   check_settle_anyPause_paysExactly — in either pause state, either settle of any unpaid exit id pays
///     exactly `amount` to `payee`, counts it, marks the id paid and consumes the message for the
///     wire-format preimage, or, when the co-signature check says no, reverts `CosignRejected` with
///     nothing paid and the id unmarked
///   check_settle_sameExitIdTwice_reverts — once a settle of an exit id pays, a second settle of that id,
///     at another leaf, for any valid message within the reserve, in either pause state and whatever the
///     co-signature check answers, reverts `ExitAlreadyPaid` with nothing paid. Its canary is
///     `test_canary_exitIdGuardAndRollback`.
///   check_settle_badCheckpoint_reverts — checkpoint 0, one past the proven tip, or one without an
///     archive root is refused with its own error, whatever the co-signature
///   check_bridge_{paused,badShape,wrongToken,secretHashOutOfRange,wireOutOfRange}_revertsBeforePool — each
///     refusal names its own error while the vault is a trap that reverts `VaultCalled` if reached
///   check_bridge_inexactPayment_reverts — a short, over or missing payment reverts, sending nothing
///   check_settle_aboveReserve_reverts — no settle above `grossAccepted - totalPaid`, paused or not
///   `check_settle_anyPause_paysExactly` and `check_settle_aboveReserve_reverts` start from a symbolic
///   earlier payout and donation (`_partlyPay`), so they cover every partly paid reserve, not only a
///   fresh clone.
///   check_settle_badPayeeOrLabel_reverts — payee 0, the clone itself, or a ragequit label 0 or ≥ p
///   check_sweep_neverMovesReserve — for any caller, recipient, amount and pause state, from any partly
///     paid reserve, a sweep of the clone's own token, a plain stray or that token's second address (the
///     clone's token is a `DoubleEntryERC20`) lands exactly when the guardian names the stray with a valid
///     recipient and a non-zero amount it holds, then moves exactly `amount` of it to `to`, and always
///     leaves `grossAccepted`, `totalPaid` and the reserve as they were. Its canary is
///     `ProcessorPortalSweepTest.test_sweep_doubleEntry_refusedWhereUncheckedDrains`.
///   check_sweepNative_neverMovesReserve — the same for forced ether: from any partly paid reserve, for
///     any caller, amount, forced balance and pause state, and a recipient that is 0, the clone, one that
///     refuses ether or an account, it lands exactly when the guardian sends a non-zero amount it holds to
///     the account, moves exactly that much ether, and leaves the counters and the reserve as they were.
///
/// halmos passes any path that reverts, so each success call sits in a try whose catch fails the
/// proof: valid inputs must succeed, which is what makes "in either pause state" a claim and not a
/// vacuity. Each refusal proof compares the whole revert data, and its canary below shows that the
/// same call with only that guard's condition lifted reaches the trap.
///
/// halmos cannot run sha256, so the proofs drive `ProcessorPortalHarness`, whose only differences are
/// a keccak content hash and a symbolic co-signature check; `check-halmos.sh` checks those at the
/// compiled level. The forge canaries etch a stand-in for halmos's cheat code first. The harness is
/// created by the real factory's address (so its `FACTORY` reads the real pause) and cloned with
/// `Clones` directly, since `createPortal` hashes its register message with sha256.
contract FormalProcessorPortalTest is Test {
    uint256 internal constant P = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    address internal constant GUARDIAN = address(0x6A);
    bytes32 internal constant HUB = bytes32(uint256(0x4B));
    uint256 internal constant SEED = 1 << 100;
    /// The exit id `_partlyPay` settles.
    bytes32 internal constant PARTLY_PAID = bytes32(uint256(0xE0));
    /// The unpaid exit id every other fixed-id settle carries.
    bytes32 internal constant EXIT = bytes32(uint256(0xE1));

    PortalFactory internal factory;
    CapturingInbox internal inbox;
    CapturingOutbox internal outbox;
    FakeRollup internal rollup;
    SymbolicVault internal vault;
    PlainERC20 internal token;
    PlainERC20 internal stray;
    ProcessorPortalHarness internal harness;
    ProcessorPortalImpl internal clone;

    function setUp() public {
        inbox = new CapturingInbox();
        outbox = new CapturingOutbox();
        rollup = new FakeRollup(address(inbox), address(outbox));
        IRegistry registry = IRegistry(address(new FakeRegistry(address(rollup))));
        vault = new SymbolicVault();
        ITeeRegistry tee = ITeeRegistry(address(new StubTeeRegistry()));
        factory = new PortalFactory(registry, HUB, IPrivacyPoolVault(address(vault)), tee, GUARDIAN);
        vm.prank(address(factory));
        harness = new ProcessorPortalHarness(registry, HUB, IPrivacyPoolVault(address(vault)), tee);
        // A plain token at its own address, so every other proof sees a plain ERC-20.
        token = new DoubleEntryERC20();
        token.mint(address(vault), 1 << 200);
        clone = ProcessorPortalImpl(
            Clones.cloneDeterministicWithImmutableArgs(address(harness), abi.encodePacked(address(token)), bytes32(0))
        );
        vm.prank(GUARDIAN);
        factory.setEntriesPaused(false);
        // A reserve for the settle proofs to pay from.
        clone.bridgeFromPool(_proof(1, 2, SEED), _notes(), bytes32(uint256(3)));
        stray = new PlainERC20("Stray", "STR");
        stray.mint(address(clone), SEED);
    }

    function check_bridge_valid_accountsExactly(uint256 nullifier, uint256 change, uint256 amount, bytes32 secretHash)
        public
    {
        _assumeWireValid(nullifier, change, amount, secretHash);
        uint256 gross = clone.grossAccepted();
        uint256 held = token.balanceOf(address(clone));
        uint256 sent = inbox.sent();

        try clone.bridgeFromPool(_proof(nullifier, change, amount), _notes(), secretHash) {}
        catch {
            assert(false);
        }

        assert(clone.grossAccepted() == gross + amount);
        assert(token.balanceOf(address(clone)) == held + amount);
        assert(inbox.sent() == sent + 1);
        assert(inbox.lastSender() == address(clone));
        assert(inbox.lastBridge() == HUB);
        assert(inbox.lastSecretHash() == secretHash);
        assert(inbox.lastContentHash() == _hash(BridgeMessageV1.bridgeContentPreimage(nullifier, change, amount)));
    }

    function check_settle_anyPause_paysExactly(
        bool paused,
        bool ragequit,
        address payee,
        uint256 amount,
        uint256 label,
        bytes32 exitId,
        uint256 paidBefore,
        uint256 donation
    ) public {
        _partlyPay(paidBefore, donation);
        vm.assume(payee != address(0) && payee != address(clone));
        vm.assume(amount > 0 && amount <= SEED - paidBefore);
        if (ragequit) vm.assume(label > 0 && label < P);
        vm.assume(exitId != PARTLY_PAID);
        vm.prank(GUARDIAN);
        factory.setEntriesPaused(paused);
        uint256 received = token.balanceOf(payee);
        uint256 held = token.balanceOf(address(clone));
        uint256 paid = clone.totalPaid();

        bytes32 consumed = keccak256(abi.encode(outbox.lastMsg()));

        (bool ok, bytes memory ret) = _settleCallOf(ragequit, payee, amount, label, 1, exitId, Epoch.wrap(1), 0);
        if (!ok) {
            assert(keccak256(ret) == keccak256(abi.encodeWithSelector(ProcessorPortalImpl.CosignRejected.selector)));
            assert(token.balanceOf(payee) == received);
            assert(token.balanceOf(address(clone)) == held);
            assert(clone.totalPaid() == paid);
            assert(!clone.exitPaid(exitId));
            assert(keccak256(abi.encode(outbox.lastMsg())) == consumed);
            return;
        }
        bytes memory preimage = ragequit
            ? BridgeMessageV1.ragequitContentPreimage(payee, amount, label)
            : BridgeMessageV1.exitContentPreimage(payee, amount);

        assert(token.balanceOf(payee) == received + amount);
        assert(token.balanceOf(address(clone)) == held - amount);
        assert(clone.totalPaid() == paid + amount);
        assert(clone.exitPaid(exitId));
        DataStructures.L2ToL1Msg memory m = outbox.lastMsg();
        assert(m.content == _hash(preimage));
        assert(m.recipient.actor == address(clone));
        assert(m.sender.actor == HUB);
    }

    /// The second settle is at another (epoch, leaf), which the capturing Outbox accepts as any leaf,
    /// so only the portal can refuse it. Its leaf index stays below 2^128 so the leaf id cannot wrap,
    /// as the real Outbox's bound on it guarantees.
    function check_settle_sameExitIdTwice_reverts(
        bool paused,
        bool ragequit,
        bool ragequitAgain,
        address payee,
        address payeeAgain,
        uint256 amount,
        uint256 amountAgain,
        uint256 label,
        uint256 labelAgain,
        bytes32 exitId,
        uint256 epoch,
        uint256 leafIndex
    ) public {
        vm.assume(payee != address(0) && payee != address(clone));
        vm.assume(payeeAgain != address(0) && payeeAgain != address(clone));
        if (ragequit) vm.assume(label > 0 && label < P);
        if (ragequitAgain) vm.assume(labelAgain > 0 && labelAgain < P);
        vm.assume(amount > 0 && amount <= SEED);
        vm.assume(amountAgain > 0 && amountAgain <= SEED - amount);
        vm.assume(leafIndex < 1 << 128 && (epoch != 1 || leafIndex != 0));
        _pause(paused);

        (bool ok, bytes memory ret) = _settleCallOf(ragequit, payee, amount, label, 1, exitId, Epoch.wrap(1), 0);
        if (!ok) {
            assert(keccak256(ret) == keccak256(abi.encodeWithSelector(ProcessorPortalImpl.CosignRejected.selector)));
            assert(!clone.exitPaid(exitId));
            return;
        }
        assert(clone.exitPaid(exitId));
        uint256 paid = clone.totalPaid();
        uint256 held = token.balanceOf(address(clone));

        (ok, ret) =
            _settleCallOf(ragequitAgain, payeeAgain, amountAgain, labelAgain, 1, exitId, Epoch.wrap(epoch), leafIndex);
        assert(!ok);
        assert(
            keccak256(ret) == keccak256(abi.encodeWithSelector(ProcessorPortalImpl.ExitAlreadyPaid.selector, exitId))
        );
        assert(clone.exitPaid(exitId));
        assert(clone.totalPaid() == paid);
        assert(token.balanceOf(address(clone)) == held);
    }

    // ─── Refusals ────────────────────────────────────────────────────────────

    function check_bridge_paused_revertsBeforePool(
        uint256 nullifier,
        uint256 change,
        uint256 amount,
        uint256 tokenId,
        bytes32 secretHash
    ) public {
        vault.setMode(SymbolicVault.Mode.Trap);
        _pause(true);
        _assertBridgeRefused(
            _signals(nullifier, change, amount, tokenId),
            secretHash,
            abi.encodeWithSelector(ProcessorPortalImpl.EntriesPaused.selector)
        );
    }

    /// Shapes are concrete, words symbolic: every row at length 0 and 2 in turn, and 7 or 9 rows.
    function check_bridge_badShape_revertsBeforePool(uint256 word, bytes32 secretHash) public {
        vault.setMode(SymbolicVault.Mode.Trap);
        bytes memory refused = abi.encodeWithSelector(ProcessorPortalImpl.BadSignalShape.selector);
        for (uint256 row; row < 8; ++row) {
            for (uint256 len; len < 3; len += 2) {
                uint256[][] memory s = _signals(word, word, word, uint160(address(token)));
                s[row] = new uint256[](len);
                _assertBridgeRefused(s, secretHash, refused);
            }
        }
        uint256[2] memory rows = [uint256(7), 9];
        for (uint256 i; i < 2; ++i) {
            uint256[][] memory s = new uint256[][](rows[i]);
            for (uint256 r; r < rows[i]; ++r) {
                s[r] = new uint256[](1);
                s[r][0] = word;
            }
            _assertBridgeRefused(s, secretHash, refused);
        }
    }

    function check_bridge_wrongToken_revertsBeforePool(
        uint256 nullifier,
        uint256 change,
        uint256 amount,
        uint256 tokenId,
        bytes32 secretHash
    ) public {
        vm.assume(tokenId != uint160(address(token)));
        vault.setMode(SymbolicVault.Mode.Trap);
        _assertBridgeRefused(
            _signals(nullifier, change, amount, tokenId),
            secretHash,
            abi.encodeWithSelector(ProcessorPortalImpl.WrongToken.selector, tokenId)
        );
    }

    function check_bridge_secretHashOutOfRange_revertsBeforePool(
        uint256 nullifier,
        uint256 change,
        uint256 amount,
        bytes32 secretHash
    ) public {
        vm.assume(secretHash == 0 || uint256(secretHash) >= P);
        vault.setMode(SymbolicVault.Mode.Trap);
        _assertBridgeRefused(
            _signals(nullifier, change, amount, uint160(address(token))),
            secretHash,
            abi.encodeWithSelector(BridgeMessageV1.SecretHashOutOfRange.selector, secretHash)
        );
    }

    /// Every nullifier or change word ≥ p and every amount outside 1..2^128 − 1, refused in argument
    /// order: the wire format is the only bound on what one bridge carries.
    function check_bridge_wireOutOfRange_revertsBeforePool(
        uint256 nullifier,
        uint256 change,
        uint256 amount,
        bytes32 secretHash
    ) public {
        vm.assume(uint256(secretHash) > 0 && uint256(secretHash) < P);
        vm.assume(nullifier >= P || change >= P || amount == 0 || amount > type(uint128).max);
        vault.setMode(SymbolicVault.Mode.Trap);
        bytes memory refused = nullifier >= P
            ? abi.encodeWithSelector(BridgeMessageV1.FieldOutOfRange.selector, nullifier)
            : change >= P
                ? abi.encodeWithSelector(BridgeMessageV1.FieldOutOfRange.selector, change)
                : abi.encodeWithSelector(BridgeMessageV1.AmountOutOfRange.selector, amount);
        _assertBridgeRefused(_signals(nullifier, change, amount, uint160(address(token))), secretHash, refused);
    }

    function check_bridge_inexactPayment_reverts(
        uint8 mode,
        uint256 nullifier,
        uint256 change,
        uint256 amount,
        bytes32 secretHash
    ) public {
        _assumeWireValid(nullifier, change, amount, secretHash);
        vm.assume(mode >= uint8(SymbolicVault.Mode.ShortPay) && mode <= uint8(SymbolicVault.Mode.NoPay));
        vault.setMode(SymbolicVault.Mode(mode));
        uint256 received = mode == uint8(SymbolicVault.Mode.ShortPay)
            ? amount - 1
            : mode == uint8(SymbolicVault.Mode.OverPay) ? amount + 1 : 0;
        _assertBridgeRefused(
            _signals(nullifier, change, amount, uint160(address(token))),
            secretHash,
            abi.encodeWithSelector(ProcessorPortalImpl.InexactPayment.selector, amount, received)
        );
    }

    function check_settle_aboveReserve_reverts(
        bool paused,
        bool ragequit,
        address payee,
        uint256 amount,
        uint256 label,
        uint256 paidBefore,
        uint256 donation
    ) public {
        _partlyPay(paidBefore, donation);
        vm.assume(payee != address(0) && payee != address(clone));
        vm.assume(amount > 0 && amount <= type(uint128).max);
        if (ragequit) vm.assume(label > 0 && label < P);
        uint256 outstanding = SEED - paidBefore;
        vm.assume(amount > outstanding);
        _pause(paused);
        _assertSettleRefused(
            ragequit,
            payee,
            amount,
            label,
            abi.encodeWithSelector(ProcessorPortalImpl.ExceedsReserve.selector, outstanding, amount)
        );
    }

    /// The rollup proves through a symbolic tip, with a root only at genesis and checkpoint 1.
    function check_settle_badCheckpoint_reverts(
        bool ragequit,
        address payee,
        uint256 amount,
        uint256 label,
        uint256 proven,
        uint256 checkpoint
    ) public {
        vm.assume(payee != address(0) && payee != address(clone));
        vm.assume(amount > 0 && amount <= SEED);
        if (ragequit) vm.assume(label > 0 && label < P);
        vm.assume(checkpoint == 0 || checkpoint > proven || checkpoint > 1);
        rollup.setProven(proven);
        bytes memory expected = checkpoint == 0
            ? abi.encodeWithSelector(ProcessorPortalImpl.UnknownCheckpoint.selector, 0)
            : checkpoint > proven
                ? abi.encodeWithSelector(ProcessorPortalImpl.UnprovenCheckpoint.selector, checkpoint, proven)
                : abi.encodeWithSelector(ProcessorPortalImpl.UnknownCheckpoint.selector, checkpoint);
        (bool ok, bytes memory ret) = _settleCallAt(ragequit, payee, amount, label, checkpoint);
        assert(!ok && keccak256(ret) == keccak256(expected));
    }

    function check_settle_badPayeeOrLabel_reverts(bool ragequit, address payee, uint256 amount, uint256 label) public {
        vm.assume(amount > 0 && amount <= clone.grossAccepted() - clone.totalPaid());
        bool badLabel = ragequit && (label == 0 || label >= P);
        vm.assume(payee == address(0) || payee == address(clone) || badLabel);
        bytes memory expected = payee == address(0)
            ? abi.encodeWithSelector(BridgeMessageV1.ZeroPayee.selector)
            : badLabel
                ? abi.encodeWithSelector(BridgeMessageV1.LabelOutOfRange.selector, label)
                : abi.encodeWithSelector(ProcessorPortalImpl.PayeeIsPortal.selector);
        _assertSettleRefused(ragequit, payee, amount, label, expected);
    }

    function check_sweep_neverMovesReserve(
        address caller,
        uint8 assetChoice,
        address to,
        uint256 amount,
        bool paused,
        uint256 paidBefore,
        uint256 donation
    ) public {
        _partlyPay(paidBefore, donation);
        _pause(paused);
        uint8 pick = assetChoice % 3;
        address asset =
            pick == 0 ? address(token) : pick == 1 ? address(stray) : DoubleEntryERC20(address(token)).LEGACY();
        uint256 gross = clone.grossAccepted();
        uint256 paid = clone.totalPaid();
        uint256 held = token.balanceOf(address(clone));
        uint256 strayHeld = stray.balanceOf(address(clone));
        uint256 received = stray.balanceOf(to);
        bool valid = caller == GUARDIAN && pick == 1 && to != address(0) && to != address(clone) && amount > 0
            && amount <= strayHeld;

        vm.prank(caller);
        (bool ok,) = address(clone).call(abi.encodeCall(ProcessorPortalImpl.sweep, (asset, to, amount)));

        assert(ok == valid);
        if (ok) {
            assert(stray.balanceOf(address(clone)) == strayHeld - amount);
            assert(stray.balanceOf(to) == received + amount);
        }
        assert(clone.grossAccepted() == gross);
        assert(clone.totalPaid() == paid);
        assert(token.balanceOf(address(clone)) == held);
    }

    function check_sweepNative_neverMovesReserve(
        address caller,
        uint8 toChoice,
        uint256 amount,
        uint256 forced,
        bool paused,
        uint256 paidBefore,
        uint256 donation
    ) public {
        _partlyPay(paidBefore, donation);
        _pause(paused);
        vm.assume(forced <= SEED);
        vm.deal(address(clone), forced);
        EtherRecipient refusing = new EtherRecipient();
        refusing.setRefuse(true);
        uint8 pick = toChoice % 4;
        address to = pick == 0 ? address(0) : pick == 1 ? address(clone) : pick == 2 ? address(refusing) : address(0xE0A);
        uint256 gross = clone.grossAccepted();
        uint256 paid = clone.totalPaid();
        uint256 held = token.balanceOf(address(clone));
        uint256 received = to.balance;
        bool valid = caller == GUARDIAN && pick == 3 && amount > 0 && amount <= forced;

        vm.prank(caller);
        (bool ok,) = address(clone).call(abi.encodeCall(ProcessorPortalImpl.sweepNative, (to, amount)));

        assert(ok == valid);
        if (ok) {
            assert(address(clone).balance == forced - amount);
            assert(to.balance == received + amount);
        }
        assert(clone.grossAccepted() == gross);
        assert(clone.totalPaid() == paid);
        assert(token.balanceOf(address(clone)) == held);
    }

    // ─── Canaries (forge): each refusal's guard is what stops the call ────────

    /// Each pair differs only in the guarded condition: refused by the portal, then the trap.
    function test_canary_eachBridgeGuardStandsBeforeTheVault() public {
        vault.setMode(SymbolicVault.Mode.Trap);
        bytes memory trapped = abi.encodeWithSelector(SymbolicVault.VaultCalled.selector);
        uint256 id = uint160(address(token));
        uint256[][] memory valid = _signals(1, 2, 1000, id);
        bytes32 secret = bytes32(uint256(3));

        _pause(true);
        _expectBridgeRevert(valid, secret, abi.encodeWithSelector(ProcessorPortalImpl.EntriesPaused.selector));
        _pause(false);
        _expectBridgeRevert(valid, secret, trapped);

        uint256[][] memory wide = _signals(1, 2, 1000, id);
        wide[3] = new uint256[](2);
        _expectBridgeRevert(wide, secret, abi.encodeWithSelector(ProcessorPortalImpl.BadSignalShape.selector));

        _expectBridgeRevert(
            _signals(1, 2, 1000, id + 1),
            secret,
            abi.encodeWithSelector(ProcessorPortalImpl.WrongToken.selector, id + 1)
        );
        _expectBridgeRevert(
            valid, bytes32(P), abi.encodeWithSelector(BridgeMessageV1.SecretHashOutOfRange.selector, bytes32(P))
        );
        _expectBridgeRevert(
            _signals(P, 2, 1000, id), secret, abi.encodeWithSelector(BridgeMessageV1.FieldOutOfRange.selector, P)
        );
        _expectBridgeRevert(_signals(P - 1, 2, 1000, id), secret, trapped);
        _expectBridgeRevert(
            _signals(1, P, 1000, id), secret, abi.encodeWithSelector(BridgeMessageV1.FieldOutOfRange.selector, P)
        );
        _expectBridgeRevert(_signals(1, P - 1, 1000, id), secret, trapped);
        uint256 over = uint256(type(uint128).max) + 1;
        _expectBridgeRevert(
            _signals(1, 2, over, id), secret, abi.encodeWithSelector(BridgeMessageV1.AmountOutOfRange.selector, over)
        );
        _expectBridgeRevert(_signals(1, 2, over - 1, id), secret, trapped);
        _expectBridgeRevert(
            _signals(1, 2, 0, id), secret, abi.encodeWithSelector(BridgeMessageV1.AmountOutOfRange.selector, 0)
        );
    }

    function test_canary_honestPaymentAndValidSettlesPass() public {
        standInForSvm(vm, true);
        _partlyPay(400, 50);
        (bool ok,) = _bridgeCall(_signals(1, 2, 1000, uint160(address(token))), bytes32(uint256(3)));
        assertTrue(ok, "an honest payment was refused");
        uint256 outstanding = clone.grossAccepted() - clone.totalPaid();
        _expectSettleRevert(
            true,
            address(0xBEEF),
            outstanding + 1,
            1,
            abi.encodeWithSelector(ProcessorPortalImpl.ExceedsReserve.selector, outstanding, outstanding + 1)
        );
        (ok,) = _settleCall(true, address(0xBEEF), outstanding, 1);
        assertTrue(ok, "a settle of exactly the reserve was refused");
        _expectSettleRevert(
            false, address(0xBEEF), 1, 0, abi.encodeWithSelector(ProcessorPortalImpl.ExceedsReserve.selector, 0, 1)
        );
    }

    /// Each checkpoint guard against its neighbour that passes, and the co-signature answer that
    /// `check_settle_anyPause_paysExactly` must tolerate.
    function test_canary_checkpointGuardsAndCosignAnswer() public {
        standInForSvm(vm, true);
        rollup.setProven(3);
        rollup.setArchive(3, bytes32(uint256(0xA2C3)));
        _expectCheckpoint(0, abi.encodeWithSelector(ProcessorPortalImpl.UnknownCheckpoint.selector, 0));
        _expectCheckpoint(2, abi.encodeWithSelector(ProcessorPortalImpl.UnknownCheckpoint.selector, 2));
        _expectCheckpoint(4, abi.encodeWithSelector(ProcessorPortalImpl.UnprovenCheckpoint.selector, 4, 3));
        standInForSvm(vm, false);
        _expectCheckpoint(3, abi.encodeWithSelector(ProcessorPortalImpl.CosignRejected.selector));
        standInForSvm(vm, true);
        (bool ok,) = _settleCallAt(false, address(0xBEEF), 1, 0, 3);
        assertTrue(ok, "a settle at a proven checkpoint with a root was refused");
    }

    /// A paid id refuses its second settle where the same call under another id pays, and a refused
    /// co-signature leaves its id unmarked, so that id then pays.
    function test_canary_exitIdGuardAndRollback() public {
        standInForSvm(vm, true);
        (bool ok,) = _settleCallOf(false, address(0xBEEF), 1, 0, 1, EXIT, Epoch.wrap(1), 0);
        assertTrue(ok, "the first settle of an exit id was refused");
        (bool again, bytes memory ret) = _settleCallOf(true, address(0xCAFE), 2, 7, 1, EXIT, Epoch.wrap(2), 1);
        assertFalse(again, "an exit id paid twice");
        assertEq(ret, abi.encodeWithSelector(ProcessorPortalImpl.ExitAlreadyPaid.selector, EXIT));
        bytes32 other = bytes32(uint256(0xE2));
        (ok,) = _settleCallOf(true, address(0xCAFE), 2, 7, 1, other, Epoch.wrap(2), 1);
        assertTrue(ok, "the same settle under an unpaid id was refused");

        bytes32 rejected = bytes32(uint256(0xE3));
        standInForSvm(vm, false);
        (ok, ret) = _settleCallOf(false, address(0xBEEF), 1, 0, 1, rejected, Epoch.wrap(3), 0);
        assertFalse(ok, "a rejected co-signature paid");
        assertEq(ret, abi.encodeWithSelector(ProcessorPortalImpl.CosignRejected.selector));
        assertFalse(clone.exitPaid(rejected), "a rejected settle marked its exit id");
        standInForSvm(vm, true);
        (ok,) = _settleCallOf(false, address(0xBEEF), 1, 0, 1, rejected, Epoch.wrap(3), 0);
        assertTrue(ok, "an exit id stayed marked after its rejected settle");
        assertEq(clone.totalPaid(), 4);
    }

    function _expectCheckpoint(uint256 checkpoint, bytes memory expected) internal {
        (bool ok, bytes memory ret) = _settleCallAt(false, address(0xBEEF), 1, 0, checkpoint);
        assertFalse(ok, "settle succeeded");
        assertEq(ret, expected);
    }

    /// The harness binds to the real factory, so its pause is the one the proofs flip.
    function test_canary_harnessReadsTheFactory() public view {
        assertEq(address(harness.FACTORY()), address(factory));
        assertEq(address(clone.underlying()), address(token));
        assertEq(clone.grossAccepted(), SEED);
    }

    function _assumeWireValid(uint256 nullifier, uint256 change, uint256 amount, bytes32 secretHash) internal pure {
        vm.assume(nullifier < P && change < P);
        vm.assume(amount > 0 && amount <= type(uint128).max);
        vm.assume(uint256(secretHash) > 0 && uint256(secretHash) < P);
    }

    /// Leaves `0 < totalPaid < grossAccepted` and a donated surplus, so a reserve check that reads the
    /// wrong counter or the balance cannot hide behind a fresh clone. The payout consumes epoch 0's
    /// ticket, never the epoch 1 ticket the proofs then settle, and its own accounting is asserted,
    /// so the proofs can take the reserve from `paid` rather than from the counters under test. Only
    /// a co-signature refusal may stop it, and that path is dropped.
    function _partlyPay(uint256 paid, uint256 donation) internal {
        vm.assume(paid > 0 && paid < SEED);
        vm.assume(donation <= SEED);
        token.mint(address(clone), donation);
        CosignV2.Cosign memory cosign = CosignV2.Cosign(1, PARTLY_PAID, "");
        (bool ok, bytes memory ret) = address(clone).call(
            abi.encodeCall(
                ProcessorPortalImpl.settlePublicExit, (address(0xBEEF), paid, Epoch.wrap(0), 1, 0, new bytes32[](0), cosign)
            )
        );
        if (!ok) {
            assert(keccak256(ret) == keccak256(abi.encodeWithSelector(ProcessorPortalImpl.CosignRejected.selector)));
            vm.assume(false);
        }
        assert(clone.grossAccepted() == SEED && clone.totalPaid() == paid);
        assert(token.balanceOf(address(clone)) == SEED + donation - paid);
    }

    function _pause(bool paused) internal {
        vm.prank(GUARDIAN);
        factory.setEntriesPaused(paused);
    }

    function _bridgeCall(uint256[][] memory signals, bytes32 secretHash) internal returns (bool, bytes memory) {
        IPrivacyPoolVault.TransactProof memory proof;
        proof.pubSignals = signals;
        return address(clone).call(abi.encodeCall(ProcessorPortalImpl.bridgeFromPool, (proof, _notes(), secretHash)));
    }

    function _settleCall(bool ragequit, address payee, uint256 amount, uint256 label)
        internal
        returns (bool, bytes memory)
    {
        return _settleCallAt(ragequit, payee, amount, label, 1);
    }

    function _settleCallAt(bool ragequit, address payee, uint256 amount, uint256 label, uint256 checkpoint)
        internal
        returns (bool, bytes memory)
    {
        return _settleCallOf(ragequit, payee, amount, label, checkpoint, EXIT, Epoch.wrap(1), 0);
    }

    function _settleCallOf(
        bool ragequit,
        address payee,
        uint256 amount,
        uint256 label,
        uint256 checkpoint,
        bytes32 exitId,
        Epoch epoch,
        uint256 leafIndex
    ) internal returns (bool, bytes memory) {
        CosignV2.Cosign memory cosign = CosignV2.Cosign(checkpoint, exitId, "");
        bytes memory data = ragequit
            ? abi.encodeCall(
                ProcessorPortalImpl.settleRagequit,
                (payee, amount, label, epoch, 1, leafIndex, new bytes32[](0), cosign)
            )
            : abi.encodeCall(
                ProcessorPortalImpl.settlePublicExit, (payee, amount, epoch, 1, leafIndex, new bytes32[](0), cosign)
            );
        return address(clone).call(data);
    }

    function _assertBridgeRefused(uint256[][] memory signals, bytes32 secretHash, bytes memory expected) internal {
        (bool ok, bytes memory ret) = _bridgeCall(signals, secretHash);
        assert(!ok && keccak256(ret) == keccak256(expected));
    }

    function _assertSettleRefused(bool ragequit, address payee, uint256 amount, uint256 label, bytes memory expected)
        internal
    {
        (bool ok, bytes memory ret) = _settleCall(ragequit, payee, amount, label);
        assert(!ok && keccak256(ret) == keccak256(expected));
    }

    function _expectBridgeRevert(uint256[][] memory signals, bytes32 secretHash, bytes memory expected) internal {
        (bool ok, bytes memory ret) = _bridgeCall(signals, secretHash);
        assertFalse(ok, "bridge succeeded");
        assertEq(ret, expected);
    }

    function _expectSettleRevert(bool ragequit, address payee, uint256 amount, uint256 label, bytes memory expected)
        internal
    {
        (bool ok, bytes memory ret) = _settleCall(ragequit, payee, amount, label);
        assertFalse(ok, "settle succeeded");
        assertEq(ret, expected);
    }

    function _hash(bytes memory preimage) internal pure returns (bytes32) {
        return bytes32(uint256(keccak256(preimage)) & type(uint248).max);
    }

    function _notes() internal pure returns (IPrivacyPoolVault.NoteData[] memory notes) {
        notes = new IPrivacyPoolVault.NoteData[](1);
        notes[0] = IPrivacyPoolVault.NoteData(bytes32(uint256(7)), hex"c0ffee");
    }

    function _proof(uint256 nullifier, uint256 change, uint256 amount)
        internal
        view
        returns (IPrivacyPoolVault.TransactProof memory proof)
    {
        proof.pubSignals = _signals(nullifier, change, amount, uint160(address(token)));
    }

    function _signals(uint256 nullifier, uint256 change, uint256 amount, uint256 tokenId)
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
    }
}
