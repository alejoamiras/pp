import { isBridgeClientError } from "@pp/bridge-core"
import type { SettleRequestFailure } from "@pp/bridge-core/settle-request"
import { BridgeFailure, ProviderError, type UiCode } from "../errors"

/**
 * bridge-core's errors where the page reads them its own way. It reports the wallet's no before
 * broadcast as `RPC_FAILED`: the page reads the wallet's refusal. It reports a proving file that failed
 * to load or to match as `SPEND_MISMATCH` (`ARTIFACT_MISMATCH`): the page reads `PROVING_FILES_FAILED`,
 * since nothing is wrong with the spend. It reports a proof the prover could not make as `RPC_FAILED`
 * with source `ProofGenerationFailed`, the pool SDK's name for it: the page reads `PROVE_FAILED`, since
 * every proof, a submit's re-proof included, is made before anything is sent. It reports a collect the
 * node refused for want of funds as `RPC_FAILED` with source `InsufficientFundsError`: the page reads
 * `SENDER_NO_ETH`.
 */
export function asPageError(err: unknown): unknown {
	if (!isBridgeClientError(err)) return err
	if (err.code === "RPC_FAILED" && err.source === "UserRejectedRequestError")
		return new ProviderError(4001, "The wallet declined the request.")
	if (err.code === "SPEND_MISMATCH" && err.source === "ARTIFACT_MISMATCH") return new BridgeFailure("PROVING_FILES_FAILED")
	if (err.code === "RPC_FAILED" && err.source === "ProofGenerationFailed") return new BridgeFailure("PROVE_FAILED")
	if (err.code === "RPC_FAILED" && err.source === "InsufficientFundsError") return new BridgeFailure("SENDER_NO_ETH")
	return err
}

/** viem's names for a wallet that lacks the send method, which bridge-core's collect reads as nothing sent. */
const NO_SEND_METHOD: ReadonlySet<unknown> = new Set([
	"MethodNotFoundRpcError",
	"MethodNotSupportedRpcError",
	"UnsupportedProviderMethodError",
])

/**
 * The enclave signer's answers to a co-signature, as the client reports them (`RPC_FAILED`, the answer as source): its
 * front unreachable, then the host's and the enclave's own codes, the client's check of the answer included.
 */
const SIGNER_ANSWERS: ReadonlyMap<unknown, UiCode> = new Map<string, UiCode>([
	["SignerUnreachable", "SIGNER_UNREACHABLE"],
	["BUSY", "SIGNER_BUSY"],
	["UNAVAILABLE", "SIGNER_BUSY"],
	["CAP_REACHED", "SIGNER_CAP_REACHED"],
	["ARCHIVE_UNPROVEN", "COLLECT_NOT_FINAL"],
	["REGISTRY_REFUSED", "SIGNER_REFUSED"],
	["REQUEST_MALFORMED", "SIGNER_REFUSED"],
	["METHOD_REFUSED", "SIGNER_REFUSED"],
	["RESPONSE_MALFORMED", "SIGNER_REFUSED"],
	["RESPONSE_MISMATCH", "SIGNER_REFUSED"],
	["PolicySignerRefused", "SIGNER_REFUSED"],
])

/**
 * Every failure a settle request is refused with (`SettleRequestError`). `RPC_INCONSISTENT` is the node's, which every
 * exit of a batch could meet: answers that contradict each other, or the receipt and message it gave when the exit read
 * ready (`TX_NOT_FOUND`, `MESSAGE_MISMATCH`). The rest are one exit's own, which can come after it reads ready: the
 * parts of its settle request the chains could not give yet, or its transaction's S1 that no policy co-signs.
 */
const SETTLE_ANSWERS: Readonly<Record<SettleRequestFailure, UiCode>> = {
	TX_NOT_FOUND: "RPC_INCONSISTENT",
	MESSAGE_MISMATCH: "RPC_INCONSISTENT",
	NODE_INCONSISTENT: "RPC_INCONSISTENT",
	S1_MISSING: "COLLECT_UNSIGNED_EXIT",
	S1_MANY: "COLLECT_REFUSED",
	S1_MALFORMED: "COLLECT_REFUSED",
	S1_INVALID: "COLLECT_REFUSED",
	SIGNER_UNREGISTERED: "COLLECT_REFUSED",
	NOT_IN_ARCHIVE: "COLLECT_NOT_FINAL",
	REGISTRATION_NOT_IN_ARCHIVE: "COLLECT_NOT_FINAL",
	ANCHOR_NOT_IN_ARCHIVE: "COLLECT_NOT_FINAL",
}

/** The policy's refusals, every code of which (`@pp/tee-policy`'s `SETTLE_REFUSALS`) starts `S2_`: one exit's own. */
const POLICY_REFUSAL = /^S2_[A-Z0-9_]+$/

const settleAnswer = (source: unknown): UiCode | undefined =>
	typeof source === "string" && Object.hasOwn(SETTLE_ANSWERS, source) ? SETTLE_ANSWERS[source as SettleRequestFailure] : undefined

const policyAnswer = (source: unknown): UiCode | undefined =>
	typeof source === "string" && POLICY_REFUSAL.test(source) ? "COLLECT_REFUSED" : undefined

/**
 * A collect's error as the page reads it: `asPageError`, and `WALLET_CANNOT_SEND` for a wallet without the send
 * method, since a retry from the same account and wallet fails the same way. bridge-core names a read the RPC
 * answered without the method the same way, so only `walletLacksSend`, the wallet's own answer to the send as
 * the guard heard it, tells the two apart. The enclave signer's answers, a node that contradicts itself, and one exit's
 * own failures each get their page code; in a `batch`, which fails whole and names no exit, any one exit's own failure
 * is `COLLECT_ALL_REFUSED`.
 */
export function asCollectError(err: unknown, walletLacksSend: boolean, o: { batch?: boolean } = {}): unknown {
	if (!isBridgeClientError(err) || err.code !== "RPC_FAILED") return asPageError(err)
	if (walletLacksSend && NO_SEND_METHOD.has(err.source)) return new BridgeFailure("WALLET_CANNOT_SEND")
	const settle = settleAnswer(err.source)
	const own = settle === "RPC_INCONSISTENT" ? undefined : (settle ?? policyAnswer(err.source))
	const code = own === undefined ? (SIGNER_ANSWERS.get(err.source) ?? settle) : o.batch ? "COLLECT_ALL_REFUSED" : own
	return code === undefined ? asPageError(err) : new BridgeFailure(code)
}
