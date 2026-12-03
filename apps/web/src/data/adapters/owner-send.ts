/**
 * Calls from the signed-in owner, as registration and the deposit send them: through the injected wallet,
 * never the demo sender, pinned to the owner and the deployment's chain behind the deny-by-default guard.
 */
import type { ClientTiming } from "@pp/bridge-core"
import {
	type Address,
	BaseError,
	ChainMismatchError,
	type Hash,
	type Hex,
	isHash,
	type PublicClient,
	TransactionExecutionError,
	UserRejectedRequestError,
} from "viem"
import { BridgeFailure, ProviderError } from "../errors"
import type { StackL1 } from "./l1"

/**
 * viem wraps the wallet's no, and its own chain check before the send, in its errors; the page reads
 * them as a top-level 4001 and `CHAIN_MISMATCH`. Only directly under viem's wrapper: one nested in
 * another failure, such as a relay's, may follow a broadcast.
 */
export function walletError(err: unknown): unknown {
	if (!(err instanceof BaseError)) return err
	let e: unknown = err
	while (e instanceof TransactionExecutionError) e = e.cause
	if (e instanceof UserRejectedRequestError) return new ProviderError(4001, "The wallet declined the request.")
	if (e instanceof ChainMismatchError) return new BridgeFailure("CHAIN_MISMATCH")
	return err
}

/**
 * Sends `call` from `owner` with no value. The guard refuses with `SESSION_CLOSED` once `open` reads false,
 * else runs `handoff` right before the wallet is asked. Resolves with the wallet's hash.
 * @throws `CHAIN_MISMATCH` when the wallet is on another chain, before the handoff
 */
export function sendFromOwner(
	l1: Pick<StackL1, "settleWallet">,
	owner: Address,
	call: { readonly to: Address; readonly data: Hex },
	handoff: () => void,
	open: () => boolean,
): Promise<Hash> {
	// viem reads the chain before it asks the wallet, so the session can close, and the same owner sign in
	// again, after the caller's checks; only the session's own state tells the two apart.
	let closed = false
	const wallet = l1.settleWallet({ sender: owner, demo: false }, () => {
		closed = !open()
		if (closed) throw new BridgeFailure("SESSION_CLOSED")
		handoff()
	})
	return wallet.sendTransaction({ to: call.to, data: call.data, value: 0n, chain: wallet.chain }).catch((err: unknown) => {
		throw closed ? new BridgeFailure("SESSION_CLOSED") : walletError(err)
	})
}

export interface MinedReceipt {
	status: "success" | "reverted"
	blockNumber: bigint
	blockHash: Hash
	/** The transaction that mined: another than the one asked for when the wallet replaced it. */
	hash: Hash
}

/** The receipt within `timing`'s wait, `null` when none came in time or the read failed. */
export function receiptWithin(
	reads: Pick<PublicClient, "waitForTransactionReceipt">,
	timing: Pick<ClientTiming, "receiptTimeoutMs" | "pollingIntervalMs">,
	hash: Hash,
): Promise<MinedReceipt | null> {
	// viem answers a replaced transaction with its replacement's receipt; one naming no transaction is none.
	return reads.waitForTransactionReceipt({ hash, timeout: timing.receiptTimeoutMs, pollingInterval: timing.pollingIntervalMs }).then(
		(r) =>
			isHash(r.transactionHash) && isHash(r.blockHash)
				? { status: r.status, blockNumber: r.blockNumber, blockHash: r.blockHash, hash: r.transactionHash }
				: null,
		() => null,
	)
}
