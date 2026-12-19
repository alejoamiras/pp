// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {Clones} from "@oz/proxy/Clones.sol";
import {ReentrancyGuardTransient} from "@oz/utils/ReentrancyGuardTransient.sol";
import {ECDSA} from "@oz/utils/cryptography/ECDSA.sol";

import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";

import {IPortalFactory} from "./interfaces/IPortalFactory.sol";
import {IPrivacyPoolVault} from "./interfaces/IPrivacyPoolVault.sol";
import {BridgeMessageV1} from "./libraries/BridgeMessageV1.sol";
import {CosignV2} from "./libraries/CosignV2.sol";
import {ITeeRegistry} from "./tee/ITeeRegistry.sol";

/// @notice The implementation every token's clone delegates to: the Privacy Pools processor that
/// holds the bridged units of one token. A clone has no initializer: its token is an immutable arg in
/// its own bytecode, the Aztec pointers and vault are immutables of this implementation, and the
/// guardian's entry pause lives on the factory. Its only storage is the two counters that bound what
/// it may ever pay and the set of exit ids it has paid. Inflow is unbounded: nothing limits what a
/// clone accepts or holds.
/// @dev Every input check and every encoding runs before the vault call; only the receipt check
/// follows it, and it reverts the whole bridge. An exit pays at most `grossAccepted - totalPaid`, so
/// a forged Outbox message can take no more than what this clone holds for the bridge, and a
/// donation is never payable. An exit also needs a co-signature (`CosignV2`) by a key `TEE_REGISTRY`
/// holds, over that message, a proven archive root and the exit's id; no path pays without one, and
/// no exit id pays twice.
/// The guardian can sweep other tokens and ether sent here by mistake,
/// never this clone's own token: a sweep writes no storage here, and that token's balance after the
/// call must equal its balance before, so every settle of this clone sees the state it would have
/// seen without the sweep.
contract ProcessorPortalImpl is ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    error ImplementationOnly();
    error EntriesPaused();
    error BadSignalShape();
    error WrongToken(uint256 tokenIdOut);
    error InexactPayment(uint256 expected, uint256 received);
    error PayeeIsPortal();
    error ExceedsReserve(uint256 outstanding, uint256 amount);
    error InexactTransfer();
    error NotGuardian();
    error UnderlyingNotSweepable();
    error BadRecipient();
    error ZeroAmount();
    error NativeTransferFailed();
    error UnderlyingMoved();
    error NoTeeRegistry();
    error UnknownCheckpoint(uint256 checkpointNumber);
    error UnprovenCheckpoint(uint256 checkpointNumber, uint256 proven);
    error UnregisteredSigner(address signer);
    error ExitAlreadyPaid(bytes32 exitId);
    /// Production `_verifyCosign` reverts with its own error instead; only a harness returns false.
    error CosignRejected();

    event BridgedFromPool(
        bytes32 indexed messageKey, uint256 leafIndex, uint256 indexed nullifier, uint256 changeCommitment, uint256 amount
    );
    /// @dev `label` 0 marks a screened public exit; a ragequit's label is never 0. `exitId` is emitted at
    /// most once per clone, so a client tracks settlement by `exitPaid(exitId)` or this topic. `(epoch,
    /// leafId)` is the Outbox leaf this settle consumed.
    event ExitSettled(
        address indexed payee,
        uint256 amount,
        uint256 indexed label,
        bytes32 indexed exitId,
        Epoch epoch,
        uint256 leafId
    );
    /// @dev `asset` 0 marks ether.
    event Swept(address indexed asset, address indexed to, uint256 amount);

    /// @dev Rows of the vault's public signals. Only a one-input, one-output spend may reach the vault,
    /// and every scalar row must hold exactly one word.
    uint256 private constant SIGNAL_ROWS = 8;
    uint256 private constant NULLIFIERS = 0;
    uint256 private constant COMMITMENTS = 1;
    uint256 private constant AMOUNT_OUT = 5;
    uint256 private constant TOKEN_ID_OUT = 6;

    IPortalFactory public immutable FACTORY;
    IInbox public immutable INBOX;
    IOutbox public immutable OUTBOX;
    IRollup public immutable ROLLUP;
    uint256 public immutable ROLLUP_VERSION;
    bytes32 public immutable L2_HUB;
    IPrivacyPoolVault public immutable POOL;
    /// @notice The enclave keys whose co-signature an exit needs; fixed for the generation.
    ITeeRegistry public immutable TEE_REGISTRY;
    /// @dev Entries and exits must run in a clone, never in this contract itself.
    address private immutable SELF;

    /// @notice Every unit the vault has paid this clone through a bridge; never decreases.
    uint256 public grossAccepted;
    /// @notice Every unit this clone has paid against a proven exit; never exceeds grossAccepted.
    uint256 public totalPaid;
    /// @notice Exit ids this clone has paid; write-once, so each pays at most once at any leaf.
    mapping(bytes32 exitId => bool) public exitPaid;

    constructor(IRegistry registry, bytes32 l2Hub, IPrivacyPoolVault pool, ITeeRegistry teeRegistry) {
        // A call to a codeless registry reverts, so every exit would fail: refuse it at deploy instead.
        if (address(teeRegistry).code.length == 0) revert NoTeeRegistry();
        FACTORY = IPortalFactory(msg.sender);
        IRollup rollup = IRollup(address(registry.getCanonicalRollup()));
        INBOX = rollup.getInbox();
        OUTBOX = rollup.getOutbox();
        ROLLUP = rollup;
        ROLLUP_VERSION = rollup.getVersion();
        L2_HUB = l2Hub;
        POOL = pool;
        TEE_REGISTRY = teeRegistry;
        SELF = address(this);
    }

    function underlying() public view returns (IERC20) {
        if (address(this) == SELF) revert ImplementationOnly();
        return IERC20(address(bytes20(Clones.fetchCloneArgs(address(this)))));
    }

    /// @notice Spends one pool note into this clone and sends its value to Aztec. The proof's public
    /// signals carry the nullifier, change commitment, amount and token; `secretHash` gates the claim.
    /// @dev The vault checks the proof and that `processor == msg.sender` and binds `data` and
    /// `noteData` through the proof's context, so this clone must pass exactly the params a client proved.
    function bridgeFromPool(
        IPrivacyPoolVault.TransactProof calldata proof,
        IPrivacyPoolVault.NoteData[] calldata noteData,
        bytes32 secretHash
    ) external nonReentrant returns (bytes32 messageKey, uint256 leafIndex) {
        if (FACTORY.entriesPaused()) revert EntriesPaused();
        uint256[][] calldata signals = proof.pubSignals;
        _requireShape(signals);
        IERC20 token = underlying();
        // The raw word, so a token id with bits above 160 or the vault's native-asset id never matches.
        uint256 tokenIdOut = signals[TOKEN_ID_OUT][0];
        if (tokenIdOut != uint160(address(token))) revert WrongToken(tokenIdOut);

        uint256 nullifier = signals[NULLIFIERS][0];
        uint256 changeCommitment = signals[COMMITMENTS][0];
        uint256 amount = signals[AMOUNT_OUT][0];
        bytes memory data = BridgeMessageV1.bridgeData(secretHash);
        bytes32 content = _contentHash(BridgeMessageV1.bridgeContentPreimage(nullifier, changeCommitment, amount));

        uint256 before = token.balanceOf(address(this));
        POOL.transact(proof, IPrivacyPoolVault.TransactParams(address(this), data), noteData);
        uint256 balance = token.balanceOf(address(this));
        if (balance < before) revert InexactPayment(amount, 0);
        if (balance - before != amount) revert InexactPayment(amount, balance - before);

        grossAccepted += amount;
        (messageKey, leafIndex) =
            INBOX.sendL2Message(DataStructures.L2Actor(L2_HUB, ROLLUP_VERSION), content, secretHash);
        emit BridgedFromPool(messageKey, leafIndex, nullifier, changeCommitment, amount);
    }

    /// @notice Pays a proven, co-signed ragequit: `amount` to `payee`, who keeps the note's `label`.
    /// Anyone may call; the message fixes the payee. Never paused.
    function settleRagequit(
        address payee,
        uint256 amount,
        uint256 label,
        Epoch epoch,
        uint256 numCheckpointsInEpoch,
        uint256 leafIndex,
        bytes32[] calldata path,
        CosignV2.Cosign calldata cosign
    ) external nonReentrant {
        bytes memory preimage = BridgeMessageV1.ragequitContentPreimage(payee, amount, label);
        _settle(payee, amount, label, preimage, epoch, numCheckpointsInEpoch, leafIndex, path, cosign);
    }

    /// @notice Pays a proven, screened, co-signed public exit: `amount` to `payee`. Anyone may call;
    /// the message fixes the payee. Never paused.
    function settlePublicExit(
        address payee,
        uint256 amount,
        Epoch epoch,
        uint256 numCheckpointsInEpoch,
        uint256 leafIndex,
        bytes32[] calldata path,
        CosignV2.Cosign calldata cosign
    ) external nonReentrant {
        bytes memory preimage = BridgeMessageV1.exitContentPreimage(payee, amount);
        _settle(payee, amount, 0, preimage, epoch, numCheckpointsInEpoch, leafIndex, path, cosign);
    }

    /// @notice Sends `amount` of a stray ERC-20 `asset` to `to`. Only the factory's current owner, the
    /// guardian; never this clone's own token. Any pause state.
    /// @dev Reverts if the clone's own token balance moves at all during the call, which refuses an
    /// `asset` that is a second entry point to that token. A token whose other entry point changes the
    /// clone's allowances, operators or transfer eligibility without moving its balance is outside the
    /// plain-ERC-20 model the bridge requires, and this check cannot see it.
    function sweep(address asset, address to, uint256 amount) external nonReentrant {
        IERC20 token = _sweepable(to, amount);
        if (asset == address(token)) revert UnderlyingNotSweepable();
        uint256 before = token.balanceOf(address(this));
        IERC20(asset).safeTransfer(to, amount);
        if (token.balanceOf(address(this)) != before) revert UnderlyingMoved();
        emit Swept(asset, to, amount);
    }

    /// @notice Sends `amount` of this clone's ether to `to`, under `sweep`'s rules. The clone accepts no
    /// ether by call, so only a forced send (a self-destruct, a block reward, a send before the clone
    /// existed) can have brought it.
    function sweepNative(address to, uint256 amount) external nonReentrant {
        IERC20 token = _sweepable(to, amount);
        uint256 before = token.balanceOf(address(this));
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert NativeTransferFailed();
        if (token.balanceOf(address(this)) != before) revert UnderlyingMoved();
        emit Swept(address(0), to, amount);
    }

    /// @dev The factory's live owner, so a handoff applies at once and a pending owner cannot sweep.
    function _sweepable(address to, uint256 amount) private view returns (IERC20 token) {
        if (msg.sender != Ownable(address(FACTORY)).owner()) revert NotGuardian();
        token = underlying();
        if (to == address(0) || to == address(this)) revert BadRecipient();
        if (amount == 0) revert ZeroAmount();
    }

    /// @dev Production is exactly Aztec's `sha256ToField`. It is the only hash on a message path, so a
    /// test harness can replace it where halmos cannot run sha256.
    function _contentHash(bytes memory preimage) internal pure virtual returns (bytes32) {
        return Hash.sha256ToField(preimage);
    }

    /// @dev Reverts unless `TEE_REGISTRY` holds the signer of `CosignV2.digest` over this message and
    /// exit id. The halmos harness swaps it for a symbolic bool (halmos cannot run sha256), so every other
    /// check of `_settle`, the checkpoint guards and `exitPaid` included, must stay outside it.
    function _verifyCosign(
        DataStructures.L2ToL1Msg memory message,
        bytes32 archiveRoot,
        bytes32 exitId,
        bytes calldata signature
    ) internal view virtual returns (bool) {
        bytes32 digest = CosignV2.digest(address(TEE_REGISTRY), archiveRoot, Hash.sha256ToField(message), exitId);
        address signer = ECDSA.recover(digest, signature);
        if (!TEE_REGISTRY.isTeeRegistered(signer)) revert UnregisteredSigner(signer);
        return true;
    }

    /// @dev Checkpoint 0 holds the genesis archive, which precedes every exit. Nothing relates the
    /// checkpoint to the exit's epoch here: `getEpochForCheckpoint` reads a circular log that reverts
    /// once a checkpoint is evicted, which would void a co-signature stored for later; the enclave
    /// proves the exit's transaction is in this archive instead.
    function _provenArchive(uint256 checkpointNumber) private view returns (bytes32 archiveRoot) {
        if (checkpointNumber == 0) revert UnknownCheckpoint(0);
        uint256 proven = ROLLUP.getProvenCheckpointNumber();
        if (checkpointNumber > proven) revert UnprovenCheckpoint(checkpointNumber, proven);
        archiveRoot = ROLLUP.archiveAt(checkpointNumber);
        if (archiveRoot == bytes32(0)) revert UnknownCheckpoint(checkpointNumber);
    }

    /// @dev A failed payout or co-signature reverts the whole call, which restores `totalPaid`, the
    /// Outbox leaf and `exitPaid`, so the exit stays retryable. The Outbox nullifies by (epoch, leaf) and
    /// this clone by exit id: identical exits are distinct L2 exits with distinct ids and each pays once,
    /// while one exit's message repeated at other leaves pays once in all.
    function _settle(
        address payee,
        uint256 amount,
        uint256 label,
        bytes memory preimage,
        Epoch epoch,
        uint256 numCheckpointsInEpoch,
        uint256 leafIndex,
        bytes32[] calldata path,
        CosignV2.Cosign calldata cosign
    ) private {
        if (payee == address(this)) revert PayeeIsPortal();
        uint256 paid = totalPaid;
        uint256 outstanding = grossAccepted - paid;
        if (amount > outstanding) revert ExceedsReserve(outstanding, amount);

        totalPaid = paid + amount;
        DataStructures.L2ToL1Msg memory message = DataStructures.L2ToL1Msg({
            sender: DataStructures.L2Actor(L2_HUB, ROLLUP_VERSION),
            recipient: DataStructures.L1Actor(address(this), block.chainid),
            content: _contentHash(preimage)
        });
        // Consumed first: the Outbox bounds path.length and leafIndex, so leafId below cannot wrap.
        OUTBOX.consume(message, epoch, numCheckpointsInEpoch, leafIndex, path);
        // The Outbox's own leaf id; leafIndex alone repeats across epochs and tree heights.
        // forge-lint: disable-next-line(incorrect-shift)
        uint256 leafId = (1 << path.length) + leafIndex;
        bytes32 archiveRoot = _provenArchive(cosign.checkpointNumber);
        if (exitPaid[cosign.exitId]) revert ExitAlreadyPaid(cosign.exitId);
        exitPaid[cosign.exitId] = true;
        if (!_verifyCosign(message, archiveRoot, cosign.exitId, cosign.signature)) revert CosignRejected();

        // Exact debit protects the reserve; what the payee nets is the token's business.
        IERC20 token = underlying();
        uint256 before = token.balanceOf(address(this));
        token.safeTransfer(payee, amount);
        uint256 balance = token.balanceOf(address(this));
        if (balance > before || before - balance != amount) revert InexactTransfer();
        emit ExitSettled(payee, amount, label, cosign.exitId, epoch, leafId);
    }

    function _requireShape(uint256[][] calldata signals) private pure {
        if (signals.length != SIGNAL_ROWS) revert BadSignalShape();
        for (uint256 row = 0; row < SIGNAL_ROWS; row++) {
            if (signals[row].length != 1) revert BadSignalShape();
        }
    }
}
