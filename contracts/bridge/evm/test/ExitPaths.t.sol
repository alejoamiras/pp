// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";
import {Vm, VmSafe} from "forge-std/Vm.sol";

import {ProcessorPortalImpl} from "../src/ProcessorPortalImpl.sol";
import {IPrivacyPoolVault} from "../src/interfaces/IPrivacyPoolVault.sol";
import {CosignV2} from "../src/libraries/CosignV2.sol";
import {PortalFixture} from "./helpers/PortalFixture.sol";
import {PlainERC20} from "./mocks/MetadataERC20s.sol";

/// The clone's own token leaves it only through `settleRagequit` and `settlePublicExit`, the two
/// callers of `_settle`. A clone forwards every call to the implementation, so the implementation's
/// ABI is the clone's whole surface: each selector in it is classified here as a settle or as
/// non-paying, and each non-paying one is called from any caller with hostile arguments while the
/// clone's state-changing calls into its token are recorded. PlainERC20 moves a holder's balance only
/// on that holder's own call or a spender it approved, so a clone that makes no such call pays nothing
/// and lets no one `transferFrom` it.
contract ExitPathsTest is PortalFixture {
    string internal constant ARTIFACT = "out/ProcessorPortalImpl.sol/ProcessorPortalImpl.json";
    address internal constant PAYEE = address(0xBEEF);
    uint256 internal constant LABEL = 0x1abe1;
    uint256 internal constant RESERVE = 10_000;
    uint256 internal constant HELD = 100;

    struct Hostile {
        address asset;
        address to;
        uint256 amount;
        bytes32 word;
    }

    PlainERC20 internal stray;

    function setUp() public {
        _deploy();
        _bridge(portal, RESERVE);
        stray = new PlainERC20("Stray", "STR");
        stray.mint(address(portal), HELD);
        vm.deal(address(portal), HELD);
    }

    /// The artifact's selectors are the table's, each once: the counts match and every one is in it.
    /// A fallback or receive runs code no selector names, so the ABI may have neither: a fallback that
    /// answered EIP-1271's `isValidSignature` could let Permit2, which `MintableERC20` pre-approves for
    /// every holder, take the clone's balance.
    function test_everyEntryPointIsClassified() public view {
        string memory json = vm.readFile(ARTIFACT);
        string[] memory signatures = vm.parseJsonKeys(json, ".methodIdentifiers");
        for (uint256 i; i < signatures.length; ++i) {
            bytes4 selector = bytes4(keccak256(bytes(signatures[i])));
            assertTrue(_isClassified(selector), string.concat("unclassified entry point ", signatures[i]));
        }
        assertEq(signatures.length, _settles().length + _nonPaying().length, "entry points");
        string[] memory kinds = abi.decode(vm.parseJson(json, ".abi[*].type"), (string[]));
        uint256 functions;
        for (uint256 i; i < kinds.length; ++i) {
            bytes32 kind = keccak256(bytes(kinds[i]));
            assertTrue(
                kind != keccak256("fallback") && kind != keccak256("receive"), string.concat("the ABI has a ", kinds[i])
            );
            if (kind == keccak256("function")) functions++;
        }
        assertEq(functions, signatures.length, "the ABI's functions");
    }

    /// Each non-paying selector, from the guardian, the factory, the clone itself or anyone, naming the
    /// clone's own token, a stray it holds or any address, with any recipient and an amount up to the
    /// reserve, makes no state-changing call into the clone's token and leaves its balance no lower,
    /// whether it lands or not. Each settle, the canary that the recording sees a payment, makes exactly
    /// one: the `transfer` of the exit's amount to its payee.
    function testFuzz_onlySettlePaysTheUnderlying(
        uint8 callerPick,
        address stranger,
        uint8 assetPick,
        address asset,
        address to,
        uint256 amount,
        bytes32 word
    ) public {
        address[4] memory callers = [GUARDIAN, address(factory), address(portal), stranger];
        address caller = callers[callerPick % 4];
        address[3] memory assets = [address(token), address(stray), asset];
        Hostile memory h = Hostile(assets[assetPick % 3], to, bound(amount, 0, RESERVE), word);

        bytes4[15] memory nonPaying = _nonPaying();
        for (uint256 i; i < nonPaying.length; ++i) {
            (bytes memory data, bool mustAnswer) = _hostileCall(nonPaying[i], h);
            uint256 held = token.balanceOf(address(portal));
            (bool ok, bytes[] memory calls) = _tokenCalls(caller, data);
            if (mustAnswer) assertTrue(ok, "a view did not answer");
            assertEq(calls.length, 0, "a non-paying entry point called into the token");
            assertGe(token.balanceOf(address(portal)), held, "a non-paying entry point lowered the balance");
        }

        bytes4[2] memory settles = _settles();
        for (uint256 i; i < settles.length; ++i) {
            uint256 paid = bound(amount, 1, RESERVE / 2);
            uint256 held = token.balanceOf(address(portal));
            (bool ok, bytes[] memory calls) = _tokenCalls(caller, _honestSettle(settles[i], paid));
            assertTrue(ok, "an honest settle reverted");
            assertEq(calls.length, 1, "a settle's calls into the token");
            assertEq(calls[0], abi.encodeCall(IERC20.transfer, (PAYEE, paid)), "a settle's payment");
            assertEq(token.balanceOf(address(portal)), held - paid, "a settle's debit");
        }
    }

    /// The guardian's sweeps that land, of a stray the clone holds and of its ether, make no
    /// state-changing call into the clone's token and leave its balance as it was: the fuzzed calls
    /// above rarely land one, as their amounts run to the reserve.
    function testFuzz_landedSweepsPayTheUnderlyingNothing(uint256 amount) public {
        amount = bound(amount, 1, HELD);
        address to = makeAddr("swept to");
        uint256 held = token.balanceOf(address(portal));
        bytes[2] memory sweeps = [
            abi.encodeCall(ProcessorPortalImpl.sweep, (address(stray), to, amount)),
            abi.encodeCall(ProcessorPortalImpl.sweepNative, (to, amount))
        ];
        for (uint256 i; i < sweeps.length; ++i) {
            (bool ok, bytes[] memory calls) = _tokenCalls(GUARDIAN, sweeps[i]);
            assertTrue(ok, "a guardian's sweep reverted");
            assertEq(calls.length, 0, "a sweep called into the token");
        }
        assertEq(stray.balanceOf(to), amount, "the stray swept");
        assertEq(to.balance, amount, "the ether swept");
        assertEq(token.balanceOf(address(portal)), held, "a sweep moved the clone's token");
    }

    /// The guardian's sweep of the clone's own token is refused for any recipient and any amount up to
    /// all the clone holds; only the recipient and zero-amount checks come first. A stranger is refused
    /// before them (ProcessorPortalFuzzTest's `testFuzz_sweep_refusesEveryOtherCaller`), and a second
    /// address of the token by the balance check (ProcessorPortalSweepTest's
    /// `test_sweep_doubleEntry_refusedWhereUncheckedDrains`).
    function testFuzz_sweepRefusesTheUnderlying(address to, uint256 amount) public {
        amount = bound(amount, 0, token.balanceOf(address(portal)));
        bytes4 expected = ProcessorPortalImpl.UnderlyingNotSweepable.selector;
        if (to == address(0) || to == address(portal)) expected = ProcessorPortalImpl.BadRecipient.selector;
        else if (amount == 0) expected = ProcessorPortalImpl.ZeroAmount.selector;
        vm.prank(GUARDIAN);
        vm.expectRevert(expected);
        portal.sweep(address(token), to, amount);
    }

    function _settles() internal pure returns (bytes4[2] memory) {
        return [ProcessorPortalImpl.settleRagequit.selector, ProcessorPortalImpl.settlePublicExit.selector];
    }

    /// The entries that write first, then the views; a public variable's getter has a selector only
    /// through an instance.
    function _nonPaying() internal view returns (bytes4[15] memory) {
        return [
            ProcessorPortalImpl.bridgeFromPool.selector,
            ProcessorPortalImpl.sweep.selector,
            ProcessorPortalImpl.sweepNative.selector,
            ProcessorPortalImpl.underlying.selector,
            portal.exitPaid.selector,
            portal.grossAccepted.selector,
            portal.totalPaid.selector,
            portal.FACTORY.selector,
            portal.INBOX.selector,
            portal.OUTBOX.selector,
            portal.ROLLUP.selector,
            portal.ROLLUP_VERSION.selector,
            portal.L2_HUB.selector,
            portal.POOL.selector,
            portal.TEE_REGISTRY.selector
        ];
    }

    function _isClassified(bytes4 selector) internal view returns (bool) {
        bytes4[2] memory settles = _settles();
        for (uint256 i; i < settles.length; ++i) {
            if (settles[i] == selector) return true;
        }
        bytes4[15] memory nonPaying = _nonPaying();
        for (uint256 i; i < nonPaying.length; ++i) {
            if (nonPaying[i] == selector) return true;
        }
        return false;
    }

    /// `selector` called with `h`. Every selector without a case here is a view taking at most one
    /// word, which must answer: a call that never ran would prove nothing.
    function _hostileCall(bytes4 selector, Hostile memory h) internal returns (bytes memory data, bool mustAnswer) {
        if (selector == ProcessorPortalImpl.bridgeFromPool.selector) {
            (IPrivacyPoolVault.TransactProof memory proof,) = _proof(portal, h.amount, h.word);
            return (abi.encodeCall(ProcessorPortalImpl.bridgeFromPool, (proof, _notes(), h.word)), false);
        }
        if (selector == ProcessorPortalImpl.sweep.selector) {
            return (abi.encodeCall(ProcessorPortalImpl.sweep, (h.asset, h.to, h.amount)), false);
        }
        if (selector == ProcessorPortalImpl.sweepNative.selector) {
            return (abi.encodeCall(ProcessorPortalImpl.sweepNative, (h.to, h.amount)), false);
        }
        return (abi.encodePacked(selector, h.word), true);
    }

    function _honestSettle(bytes4 selector, uint256 amount) internal returns (bytes memory) {
        bytes32[] memory path = new bytes32[](0);
        if (selector == ProcessorPortalImpl.settleRagequit.selector) {
            CosignV2.Cosign memory cosign = _ragequitCosign(address(portal), PAYEE, amount, LABEL);
            return abi.encodeCall(
                ProcessorPortalImpl.settleRagequit, (PAYEE, amount, LABEL, Epoch.wrap(1), 1, 0, path, cosign)
            );
        }
        require(selector == ProcessorPortalImpl.settlePublicExit.selector, "a settle without an honest call");
        return abi.encodeCall(
            ProcessorPortalImpl.settlePublicExit,
            (PAYEE, amount, Epoch.wrap(1), 1, 0, path, _exitCosign(address(portal), PAYEE, amount))
        );
    }

    /// The calldata of every call that may change state (any but a staticcall) the clone makes into its
    /// token while `caller` sends it `data`, in frames that reverted too. A bare ether send, a call with
    /// no calldata, reaches no code of PlainERC20, which has no receive, so it is left out.
    function _tokenCalls(address caller, bytes memory data) internal returns (bool ok, bytes[] memory calls) {
        vm.startStateDiffRecording();
        vm.prank(caller);
        (ok,) = address(portal).call(data);
        Vm.AccountAccess[] memory accesses = vm.stopAndReturnStateDiff();
        calls = new bytes[](accesses.length);
        uint256 n;
        for (uint256 i; i < accesses.length; ++i) {
            Vm.AccountAccess memory a = accesses[i];
            bool writes = a.kind == VmSafe.AccountAccessKind.Call || a.kind == VmSafe.AccountAccessKind.CallCode
                || a.kind == VmSafe.AccountAccessKind.DelegateCall;
            bool bareSend = a.kind == VmSafe.AccountAccessKind.Call && a.data.length == 0;
            if (a.account == address(token) && a.accessor == address(portal) && writes && !bareSend) {
                calls[n++] = a.data;
            }
        }
        assembly ("memory-safe") {
            mstore(calls, n)
        }
    }
}
