// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Epoch} from "@aztec/core/libraries/TimeLib.sol";

import {ProcessorPortalImpl} from "../src/ProcessorPortalImpl.sol";
import {CosignV2} from "../src/libraries/CosignV2.sol";
import {PortalFixture} from "./helpers/PortalFixture.sol";

/// A co-signature names an archive root, not a checkpoint: the portal reads the root of the checkpoint
/// a settle names, and only once the rollup has proven it. The fake rollup plays the real one's
/// `archiveAt`: a pending checkpoint has its root, a pruned one reads 0 until a new checkpoint takes
/// its number.
contract ExitBindingTest is PortalFixture {
    address internal constant PAYEE = address(0xBEEF);
    bytes32 internal constant PENDING_ROOT = bytes32(uint256(0xA2C2));
    bytes32 internal constant REORGED_ROOT = bytes32(uint256(0xB2C2));

    function setUp() public {
        _deploy();
        _bridge(portal, 1000);
    }

    /// Nothing pays while the checkpoint a co-signature names is not proven, and the exit pays once after.
    /// The enclave co-signed checkpoint 2 while it was pending: that co-signature pays nothing while the
    /// checkpoint is pending, once it is pruned, once another checkpoint 2 is proposed, and once that one
    /// is proven. The same exit then pays once under a co-signature over the proven root.
    function test_pendingCosign_neverPaysThroughPruneAndReorg() public {
        bytes memory preimage = _exitPreimage(PAYEE, 1);
        bytes32 exitId = _freshExitId();
        CosignV2.Cosign memory early = _cosign(ENCLAVE_KEY, address(portal), preimage, exitId, 2, PENDING_ROOT);
        bytes memory unproven = abi.encodeWithSelector(ProcessorPortalImpl.UnprovenCheckpoint.selector, 2, 1);

        fakeRollup.setArchive(2, PENDING_ROOT);
        _refused(early, unproven, 0);
        fakeRollup.setArchive(2, bytes32(0));
        _refused(early, unproven, 0);
        fakeRollup.setArchive(2, REORGED_ROOT);
        _refused(early, unproven, 0);
        fakeRollup.setProven(2);
        vm.expectPartialRevert(ProcessorPortalImpl.UnregisteredSigner.selector);
        portal.settlePublicExit(PAYEE, 1, Epoch.wrap(1), 1, 0, new bytes32[](0), early);
        assertEq(token.balanceOf(PAYEE), 0, "a refused settle paid");
        assertFalse(portal.exitPaid(exitId), "a refused settle marked its exit paid");

        CosignV2.Cosign memory proven = _cosign(ENCLAVE_KEY, address(portal), preimage, exitId, 2, REORGED_ROOT);
        portal.settlePublicExit(PAYEE, 1, Epoch.wrap(1), 1, 0, new bytes32[](0), proven);
        assertEq(token.balanceOf(PAYEE), 1);
        assertTrue(portal.exitPaid(exitId));
        _refused(proven, abi.encodeWithSelector(ProcessorPortalImpl.ExitAlreadyPaid.selector, exitId), 1);
    }

    function _refused(CosignV2.Cosign memory c, bytes memory revertData, uint256 paid) internal {
        vm.expectRevert(revertData);
        portal.settlePublicExit(PAYEE, 1, Epoch.wrap(1), 1, 0, new bytes32[](0), c);
        assertEq(token.balanceOf(PAYEE), paid, "a refused settle paid");
        assertEq(portal.exitPaid(c.exitId), paid == 1, "a refused settle changed whether its exit is paid");
    }
}
