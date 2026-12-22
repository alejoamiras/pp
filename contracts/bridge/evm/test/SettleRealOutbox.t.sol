// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Outbox} from "@aztec/core/messagebridge/Outbox.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Errors} from "@aztec/core/libraries/Errors.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";
import {ERC1967Proxy} from "@oz/proxy/ERC1967/ERC1967Proxy.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {Vm} from "forge-std/Vm.sol";

import {ProcessorPortalImpl} from "../src/ProcessorPortalImpl.sol";
import {BridgeMessageV1} from "../src/libraries/BridgeMessageV1.sol";
import {CosignV2} from "../src/libraries/CosignV2.sol";
import {PortalFixture} from "./helpers/PortalFixture.sol";
import {PlainERC20} from "./mocks/MetadataERC20s.sol";
import {BlocklistERC20, FreezableERC20, SurchargeERC20} from "./mocks/PayoutERC20s.sol";

/// Settles through Aztec's real Outbox, with its membership proofs and per-epoch nullifier bitmap,
/// where the capturing fake accepts anything any number of times. The rollup is a bare address: the
/// one party allowed to insert a root.
///
/// The proven epoch holds four leaves for `portal`: `[alice's ragequit of 200 under LABEL, bob's
/// public exit of 300, 0, 0]`. The reserve comes from a real bridge, so `grossAccepted` covers it.
contract SettleRealOutboxTest is PortalFixture {
    uint256 internal constant CHECKPOINTS = 3;
    uint256 internal constant RESERVE = 10_000;
    uint256 internal constant LABEL = 11;
    Epoch internal constant EPOCH = Epoch.wrap(7);
    uint256 internal constant PUBLIC_EXIT_GAS_BOUND = 214_000;
    uint256 internal constant RAGEQUIT_GAS_BOUND = 215_000;
    uint256 internal constant COLD_PROXIED_GAS_BOUND = 242_000;
    uint256 internal constant DEEP_LEVELS = 5;
    Epoch internal constant DEEP_EPOCH = Epoch.wrap(13);

    address internal rollup = makeAddr("rollup");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    Outbox internal real;
    bytes32 internal aliceLeaf;
    bytes32 internal bobLeaf;
    bytes32 internal emptyPair;
    bytes32 internal root;
    /// A clone of a proxied token with nothing paid yet, whose `DEEP_EPOCH` tree holds bob's exit of 300
    /// at leaf 0 under `deepPath`. Built here, a transaction before any test, so every slot starts cold.
    ProcessorPortalImpl internal proxied;
    bytes32[] internal deepPath;

    function setUp() public {
        real = new Outbox(rollup, VERSION);
        _deployWith(address(real));
        _bridge(portal, RESERVE);
        aliceLeaf = _leaf(portal, BridgeMessageV1.ragequitContentPreimage(alice, 200, LABEL));
        bobLeaf = _leaf(portal, BridgeMessageV1.exitContentPreimage(bob, 300));
        emptyPair = _parent(bytes32(0), bytes32(0));
        root = _parent(_parent(aliceLeaf, bobLeaf), emptyPair);
        _insert(EPOCH, CHECKPOINTS, root);

        bytes memory mint = abi.encodeCall(BlocklistERC20.mint, (address(vault), 1 << 200));
        proxied =
            ProcessorPortalImpl(factory.createPortal(address(new ERC1967Proxy(address(new BlocklistERC20()), mint))));
        _bridge(proxied, RESERVE);
        bytes32 node = _leaf(proxied, BridgeMessageV1.exitContentPreimage(bob, 300));
        for (uint256 i; i < DEEP_LEVELS; ++i) {
            deepPath.push(keccak256(abi.encode("sibling", i)));
            node = _parent(node, deepPath[i]);
        }
        _insert(DEEP_EPOCH, 1, node);
    }

    /// A replayed ticket meets the Outbox's refusal before the portal reads its exit id.
    function test_eachTicketPaysOnce() public {
        bytes32 aliceExit = _exitId(keccak256("alice tx"), 0);
        bytes32 bobExit = _exitId(keccak256("bob tx"), 0);
        vm.expectEmit(address(portal));
        emit ProcessorPortalImpl.ExitSettled(alice, 200, LABEL, aliceExit, EPOCH, 4);
        _settleRagequitAt(portal, alice, 200, LABEL, EPOCH, CHECKPOINTS, 0, _path(bobLeaf, emptyPair), aliceExit);
        vm.expectEmit(address(portal));
        emit ProcessorPortalImpl.ExitSettled(bob, 300, 0, bobExit, EPOCH, 5);
        _settlePublicExitAt(portal, bob, 300, EPOCH, CHECKPOINTS, 1, _path(aliceLeaf, emptyPair), bobExit);

        _expectSettleRevert(abi.encodeWithSelector(Errors.Outbox__AlreadyNullified.selector, EPOCH, 4));
        _settleRagequitAt(portal, alice, 200, LABEL, EPOCH, CHECKPOINTS, 0, _path(bobLeaf, emptyPair), aliceExit);
        _expectSettleRevert(abi.encodeWithSelector(Errors.Outbox__AlreadyNullified.selector, EPOCH, 5));
        _settlePublicExitAt(portal, bob, 300, EPOCH, CHECKPOINTS, 1, _path(aliceLeaf, emptyPair));
        _assertPaid(200, 300);
    }

    /// A sweep is no settlement and takes nothing that backs one: it consumes no Outbox leaf, emits no
    /// `ExitSettled`, and refuses the clone's own token, so every pending ticket still pays in full to any
    /// relayer, beside a bridge another relayer lands after it.
    function test_sweep_leavesEveryTicketWholeForAnyRelayer() public {
        PlainERC20 stray = new PlainERC20("Stray", "STR");
        stray.mint(address(portal), 50);
        vm.deal(address(portal), 1 ether);
        vm.prank(GUARDIAN);
        vm.expectRevert(ProcessorPortalImpl.UnderlyingNotSweepable.selector);
        portal.sweep(address(token), GUARDIAN, RESERVE);

        vm.recordLogs();
        vm.startPrank(GUARDIAN);
        portal.sweep(address(stray), GUARDIAN, 50);
        portal.sweepNative(GUARDIAN, 1 ether);
        vm.stopPrank();
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 fromPortal;
        for (uint256 i; i < logs.length; ++i) {
            assertTrue(logs[i].emitter != address(real), "the Outbox saw a sweep");
            if (logs[i].emitter != address(portal)) continue;
            assertEq(logs[i].topics[0], ProcessorPortalImpl.Swept.selector, "a sweep emitted more than Swept");
            ++fromPortal;
        }
        assertEq(fromPortal, 2);
        assertFalse(real.hasMessageBeenConsumedAtEpoch(EPOCH, 4));
        assertFalse(real.hasMessageBeenConsumedAtEpoch(EPOCH, 5));
        assertEq(portal.grossAccepted(), RESERVE, "grossAccepted");
        _assertPaid(0, 0);

        address relayer = makeAddr("relayer");
        vm.startPrank(relayer);
        _bridge(portal, 700);
        _settleRagequitAt(portal, alice, 200, LABEL, EPOCH, CHECKPOINTS, 0, _path(bobLeaf, emptyPair));
        _settlePublicExitAt(portal, bob, 300, EPOCH, CHECKPOINTS, 1, _path(aliceLeaf, emptyPair));
        vm.stopPrank();
        assertEq(token.balanceOf(alice), 200, "alice");
        assertEq(token.balanceOf(bob), 300, "bob");
        assertEq(portal.grossAccepted(), RESERVE + 700, "grossAccepted");
        assertEq(portal.totalPaid(), 500, "totalPaid");
        assertEq(token.balanceOf(address(portal)), portal.grossAccepted() - portal.totalPaid(), "reserve");
    }

    /// A longer proof of the same epoch fills a padding leaf, so the same messages sit at the same
    /// positions under a second root, while the first root stays. Both share the epoch's nullifiers: a
    /// ticket spent under either stays spent under the other.
    function test_extendingRoot_doesNotReopenASpentTicket() public {
        Epoch e = Epoch.wrap(12);
        address carol = makeAddr("carol");
        address dave = makeAddr("dave");
        bytes32 carolLeaf = _leaf(portal, BridgeMessageV1.exitContentPreimage(carol, 50));
        bytes32 daveLeaf = _leaf(portal, BridgeMessageV1.exitContentPreimage(dave, 25));
        bytes32 left = _parent(aliceLeaf, bobLeaf);
        bytes32 shortRight = _parent(carolLeaf, 0);
        bytes32 grownRight = _parent(carolLeaf, daveLeaf);
        bytes32 shortRoot = _parent(left, shortRight);
        bytes32 grownRoot = _parent(left, grownRight);
        _insert(e, CHECKPOINTS, shortRoot);
        _settleRagequitAt(portal, alice, 200, LABEL, e, CHECKPOINTS, 0, _path(bobLeaf, shortRight));
        _insert(e, CHECKPOINTS + 1, grownRoot);

        // The first root still pays an unspent ticket; the second pays carol, and dave, whom only it holds.
        _settlePublicExitAt(portal, bob, 300, e, CHECKPOINTS, 1, _path(aliceLeaf, shortRight));
        _settlePublicExitAt(portal, carol, 50, e, CHECKPOINTS + 1, 2, _path(daveLeaf, left));
        _settlePublicExitAt(portal, dave, 25, e, CHECKPOINTS + 1, 3, _path(carolLeaf, left));

        // First-root spends hold under the second root, and carol's second-root spend under the first.
        _expectSettleRevert(abi.encodeWithSelector(Errors.Outbox__AlreadyNullified.selector, e, 4));
        _settleRagequitAt(portal, alice, 200, LABEL, e, CHECKPOINTS + 1, 0, _path(bobLeaf, grownRight));
        _expectSettleRevert(abi.encodeWithSelector(Errors.Outbox__AlreadyNullified.selector, e, 5));
        _settlePublicExitAt(portal, bob, 300, e, CHECKPOINTS + 1, 1, _path(aliceLeaf, grownRight));
        _expectSettleRevert(abi.encodeWithSelector(Errors.Outbox__AlreadyNullified.selector, e, 6));
        _settlePublicExitAt(portal, carol, 50, e, CHECKPOINTS, 2, _path(bytes32(0), left));
        assertEq(token.balanceOf(alice), 200, "alice");
        assertEq(token.balanceOf(bob), 300, "bob");
        assertEq(token.balanceOf(carol), 50, "carol");
        assertEq(token.balanceOf(dave), 25, "dave");
        assertEq(portal.totalPaid(), 575, "totalPaid");
        assertEq(token.balanceOf(address(portal)), RESERVE - 575, "reserve");
    }

    /// Two identical exits of one L2 transaction, at indexes 0 and 1, have their own ids, and each pays
    /// once at its own leaf: the second's leaf is refused under the first's paid id and stays unconsumed.
    /// The same message also sits at leaves nobody has consumed (epoch 8 and `EPOCH`), and a settle there
    /// under either paid id is refused although the Outbox would let it consume; a third exit id pays
    /// at one of those leaves, so the refusal is the id's and not the leaf's.
    function test_identicalExits_payOncePerExitId() public {
        Epoch pair = Epoch.wrap(9);
        _insert(pair, 1, _parent(_parent(aliceLeaf, aliceLeaf), emptyPair));
        Epoch twin = Epoch.wrap(8);
        _insert(twin, 1, root);
        bytes32 first = _exitId(keccak256("alice tx"), 0);
        bytes32 second = _exitId(keccak256("alice tx"), 1);

        vm.expectEmit(address(portal));
        emit ProcessorPortalImpl.ExitSettled(alice, 200, LABEL, first, pair, 4);
        _settleRagequitAt(portal, alice, 200, LABEL, pair, 1, 0, _path(aliceLeaf, emptyPair), first);
        _expectSettleRevert(abi.encodeWithSelector(ProcessorPortalImpl.ExitAlreadyPaid.selector, first));
        _settleRagequitAt(portal, alice, 200, LABEL, pair, 1, 1, _path(aliceLeaf, emptyPair), first);
        assertFalse(real.hasMessageBeenConsumedAtEpoch(pair, 5), "a refused settle consumed the second leaf");
        vm.expectEmit(address(portal));
        emit ProcessorPortalImpl.ExitSettled(alice, 200, LABEL, second, pair, 5);
        _settleRagequitAt(portal, alice, 200, LABEL, pair, 1, 1, _path(aliceLeaf, emptyPair), second);

        bytes32[2] memory paid = [first, second];
        for (uint256 i; i < 2; ++i) {
            _expectSettleRevert(abi.encodeWithSelector(ProcessorPortalImpl.ExitAlreadyPaid.selector, paid[i]));
            _settleRagequitAt(portal, alice, 200, LABEL, twin, 1, 0, _path(bobLeaf, emptyPair), paid[i]);
            _expectSettleRevert(abi.encodeWithSelector(ProcessorPortalImpl.ExitAlreadyPaid.selector, paid[i]));
            _settleRagequitAt(portal, alice, 200, LABEL, EPOCH, CHECKPOINTS, 0, _path(bobLeaf, emptyPair), paid[i]);
            _expectSettleRevert(abi.encodeWithSelector(Errors.Outbox__AlreadyNullified.selector, pair, 4 + i));
            _settleRagequitAt(portal, alice, 200, LABEL, pair, 1, i, _path(aliceLeaf, emptyPair), paid[i]);
        }
        assertFalse(real.hasMessageBeenConsumedAtEpoch(twin, 4));
        assertFalse(real.hasMessageBeenConsumedAtEpoch(EPOCH, 4));
        _assertPaid(400, 0);

        bytes32 third = _exitId(keccak256("alice tx 3"), 0);
        _settleRagequitAt(portal, alice, 200, LABEL, twin, 1, 0, _path(bobLeaf, emptyPair), third);
        assertTrue(portal.exitPaid(first) && portal.exitPaid(second) && portal.exitPaid(third));
        _assertPaid(600, 0);
    }

    /// What a relayer's settle executes against the real Outbox, whose proof check and nullifier bitmap the
    /// fakes skip: a two-level path, a cold exit id and a payee's first payout. Excludes the transaction's
    /// base cost and calldata; each bound is about 10% over the measured cost.
    function test_realOutbox_settlePublicExitGas() public {
        bytes32[] memory path = _path(aliceLeaf, emptyPair);
        CosignV2.Cosign memory c = _exitCosign(address(portal), bob, 300, _exitId(keccak256("bob tx"), 0));
        uint256 start = gasleft();
        portal.settlePublicExit(bob, 300, EPOCH, CHECKPOINTS, 1, path, c);
        uint256 used = start - gasleft();
        emit log_named_uint("settlePublicExit, real Outbox", used);
        assertLt(used, PUBLIC_EXIT_GAS_BOUND);
        _assertPaid(0, 300);
    }

    /// A settle with every account and slot cold, paid in a proxied token that reads a pause flag and two
    /// blocklist entries as FiatToken's does: the clone's first payout, the epoch's first consumed leaf, a
    /// five-level path and the payee's first balance. Excludes the transaction's base cost and calldata;
    /// the bound is about 10% over. The rollup and TEE registry are this fixture's fakes; the local-network
    /// public-exit test holds a settle against the real ones to one batch ticket's share. This suite
    /// compiles the Outbox with the repository's settings, which cost about 3.7k a path level where
    /// Aztec's deployed bytecode costs 1.4k, so its figures overstate a settle on chain.
    function test_realOutbox_coldProxiedSettleGas() public {
        ProcessorPortalImpl p = proxied;
        address payee = bob;
        bytes32[] memory path = deepPath;
        bytes32 exitId = _exitId(keccak256("bob tx"), 0);
        CosignV2.Cosign memory c = _exitCosign(address(p), payee, 300, exitId);
        uint256 start = gasleft();
        p.settlePublicExit(payee, 300, DEEP_EPOCH, 1, 0, path, c);
        uint256 used = start - gasleft();
        emit log_named_uint("settlePublicExit, proxied token, all cold, 5 levels", used);
        assertLt(used, COLD_PROXIED_GAS_BOUND);
        assertTrue(p.exitPaid(exitId));
        assertEq(IERC20(p.underlying()).balanceOf(payee), 300);
    }

    function test_realOutbox_settleRagequitGas() public {
        bytes32[] memory path = _path(bobLeaf, emptyPair);
        CosignV2.Cosign memory c =
            _ragequitCosign(address(portal), alice, 200, LABEL, _exitId(keccak256("alice tx"), 0));
        uint256 start = gasleft();
        portal.settleRagequit(alice, 200, LABEL, EPOCH, CHECKPOINTS, 0, path, c);
        uint256 used = start - gasleft();
        emit log_named_uint("settleRagequit, real Outbox", used);
        assertLt(used, RAGEQUIT_GAS_BOUND);
        _assertPaid(200, 0);
    }

    /// The tag in each preimage keeps a ragequit from settling as a public exit and the reverse.
    function test_ragequitAndPublicExitDoNotCross() public {
        _expectInvalidRoot(_leaf(portal, BridgeMessageV1.exitContentPreimage(alice, 200)), bobLeaf, 0);
        _settlePublicExitAt(portal, alice, 200, EPOCH, CHECKPOINTS, 0, _path(bobLeaf, emptyPair));
        _expectInvalidRoot(_leaf(portal, BridgeMessageV1.ragequitContentPreimage(bob, 300, 1)), aliceLeaf, 1);
        _settleRagequitAt(portal, bob, 300, 1, EPOCH, CHECKPOINTS, 1, _path(aliceLeaf, emptyPair));
        _assertPaid(0, 0);
        assertFalse(real.hasMessageBeenConsumedAtEpoch(EPOCH, 4));
        assertFalse(real.hasMessageBeenConsumedAtEpoch(EPOCH, 5));
    }

    /// The co-signature is checked after the Outbox consumes and the exit id is marked, so a refused
    /// one takes both with it and the same exit still pays.
    function test_refusedCosign_leavesTheTicket() public {
        uint256 stranger = 0x5742A;
        bytes32[] memory path = _path(aliceLeaf, emptyPair);
        bytes32 exitId = _exitId(keccak256("bob tx"), 0);
        CosignV2.Cosign memory c =
            _cosign(stranger, address(portal), _exitPreimage(bob, 300), exitId, 1, cosigning.archive1);
        vm.expectRevert(abi.encodeWithSelector(ProcessorPortalImpl.UnregisteredSigner.selector, vm.addr(stranger)));
        portal.settlePublicExit(bob, 300, EPOCH, CHECKPOINTS, 1, path, c);
        assertFalse(real.hasMessageBeenConsumedAtEpoch(EPOCH, 5));
        assertFalse(portal.exitPaid(exitId));

        _settlePublicExitAt(portal, bob, 300, EPOCH, CHECKPOINTS, 1, path, exitId);
        assertTrue(real.hasMessageBeenConsumedAtEpoch(EPOCH, 5));
        assertTrue(portal.exitPaid(exitId));
        assertEq(token.balanceOf(bob), 300);
    }

    /// The Outbox bounds the path before the leaf id is computed or the co-signature read, so an
    /// out-of-range proof meets the Outbox's own error whatever it is signed with.
    function test_malformedPath_isRefusedByTheOutboxFirst() public {
        CosignV2.Cosign memory none = CosignV2.Cosign(1, bytes32(0), "");
        bytes32[] memory path = _path(aliceLeaf, emptyPair);
        vm.expectRevert(abi.encodeWithSelector(Errors.Outbox__LeafIndexOutOfBounds.selector, 4, 2));
        portal.settlePublicExit(bob, 300, EPOCH, CHECKPOINTS, 4, path, none);
        // A leaf id computed first would overflow here and panic instead.
        vm.expectRevert(abi.encodeWithSelector(Errors.Outbox__LeafIndexOutOfBounds.selector, type(uint256).max, 2));
        portal.settlePublicExit(bob, 300, EPOCH, CHECKPOINTS, type(uint256).max, path, none);
        vm.expectRevert(Errors.Outbox__PathTooLong.selector);
        portal.settlePublicExit(bob, 300, EPOCH, CHECKPOINTS, 0, new bytes32[](256), none);
    }

    /// The message names its portal, so a proof for one clone cannot drain another's reserve.
    function test_anotherClonesProofIsUseless() public {
        PlainERC20 rich = new PlainERC20("Rich", "RICH");
        rich.mint(address(vault), 1 << 200);
        ProcessorPortalImpl other = ProcessorPortalImpl(factory.createPortal(address(rich)));
        _bridge(other, RESERVE);

        _expectInvalidRoot(_leaf(other, BridgeMessageV1.exitContentPreimage(bob, 300)), aliceLeaf, 1);
        _settlePublicExitAt(other, bob, 300, EPOCH, CHECKPOINTS, 1, _path(aliceLeaf, emptyPair));
        assertEq(rich.balanceOf(address(other)), RESERVE, "other reserve");
        assertEq(other.totalPaid(), 0);
    }

    /// A payout that reverts takes the consumption, the exit id and the count with it: the same
    /// ticket pays once the token lets it.
    function test_failedPayout_leavesTheTicket() public {
        FreezableERC20 t = new FreezableERC20();
        (ProcessorPortalImpl p, bytes32[] memory path) = _soleExit(t, Epoch.wrap(10));
        bytes32 exitId = _exitId(keccak256("bob tx"), 0);
        t.freeze(address(p), true);

        _expectSettleRevert(abi.encodeWithSelector(FreezableERC20.Frozen.selector, address(p)));
        _settlePublicExitAt(p, bob, 300, Epoch.wrap(10), 1, 0, path, exitId);
        assertFalse(real.hasMessageBeenConsumedAtEpoch(Epoch.wrap(10), 2));
        assertFalse(p.exitPaid(exitId));
        assertEq(p.totalPaid(), 0);

        t.freeze(address(p), false);
        _settlePublicExitAt(p, bob, 300, Epoch.wrap(10), 1, 0, path, exitId);
        assertEq(t.balanceOf(bob), 300);
        assertTrue(real.hasMessageBeenConsumedAtEpoch(Epoch.wrap(10), 2));
        assertTrue(p.exitPaid(exitId));
    }

    /// A token that debits the payer more than `amount` is refused, leaving balances, counters and
    /// the ticket as they were.
    function test_surchargePayout_isRefusedAndLeavesTheTicket() public {
        SurchargeERC20 t = new SurchargeERC20();
        (ProcessorPortalImpl p, bytes32[] memory path) = _soleExit(t, Epoch.wrap(11));
        uint256 held = t.balanceOf(address(p));
        bytes32 exitId = _exitId(keccak256("bob tx"), 0);

        _expectSettleRevert(ProcessorPortalImpl.InexactTransfer.selector);
        _settlePublicExitAt(p, bob, 300, Epoch.wrap(11), 1, 0, path, exitId);
        assertFalse(p.exitPaid(exitId));
        assertEq(t.balanceOf(address(p)), held);
        assertEq(t.balanceOf(bob), 0);
        assertEq(p.totalPaid(), 0);
        assertFalse(real.hasMessageBeenConsumedAtEpoch(Epoch.wrap(11), 2));
    }

    /// A clone of `t` with a bridged reserve and an epoch whose two-leaf tree holds bob's exit of 300.
    function _soleExit(IERC20 t, Epoch epoch) internal returns (ProcessorPortalImpl p, bytes32[] memory path) {
        (bool ok,) = address(t).call(abi.encodeWithSignature("mint(address,uint256)", address(vault), 1 << 200));
        assertTrue(ok);
        p = ProcessorPortalImpl(factory.createPortal(address(t)));
        _bridge(p, RESERVE);
        bytes32 leaf = _leaf(p, BridgeMessageV1.exitContentPreimage(bob, 300));
        _insert(epoch, 1, _parent(leaf, 0));
        path = new bytes32[](1);
    }

    function _leaf(ProcessorPortalImpl on, bytes memory preimage) internal view returns (bytes32) {
        return Hash.sha256ToField(
            DataStructures.L2ToL1Msg({
                sender: DataStructures.L2Actor(HUB, VERSION),
                recipient: DataStructures.L1Actor(address(on), block.chainid),
                content: Hash.sha256ToField(preimage)
            })
        );
    }

    function _parent(bytes32 left, bytes32 right) internal pure returns (bytes32) {
        return Hash.sha256ToField(bytes.concat(left, right));
    }

    function _path(bytes32 sibling, bytes32 uncle) internal pure returns (bytes32[] memory path) {
        path = new bytes32[](2);
        path[0] = sibling;
        path[1] = uncle;
    }

    /// For a leaf presented at position 0 or 1 of the first epoch's tree.
    function _expectInvalidRoot(bytes32 leaf, bytes32 sibling, uint256 index) internal {
        bytes32 pair = index == 0 ? _parent(leaf, sibling) : _parent(sibling, leaf);
        _expectSettleRevert(
            abi.encodeWithSelector(Errors.MerkleLib__InvalidRoot.selector, root, _parent(pair, emptyPair), leaf, index)
        );
    }

    /// Roots are hashed before this is called: sha256 is a precompile call and would take the prank.
    function _insert(Epoch epoch, uint256 checkpoints, bytes32 r) internal {
        vm.prank(rollup);
        real.insert(epoch, checkpoints, r);
    }

    function _assertPaid(uint256 toAlice, uint256 toBob) internal view {
        assertEq(token.balanceOf(alice), toAlice, "alice");
        assertEq(token.balanceOf(bob), toBob, "bob");
        assertEq(token.balanceOf(address(portal)), RESERVE - toAlice - toBob, "reserve");
        assertEq(portal.totalPaid(), toAlice + toBob, "totalPaid");
    }
}
