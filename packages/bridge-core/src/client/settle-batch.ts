import type { Account, Hash, Hex, WalletClient } from "viem"
import { isAddressEqual } from "viem"
import { BridgeClientError } from "./errors"
import { exitState, settledAt } from "./exits"
import { type ExitContext, type ExitProof, exitReads, settleData, settlingAccount, walletSend } from "./exits-chain"
import { MAX_SETTLES, settleBatchCall } from "./multicall"
import type { ExitTicket } from "./types"

/**
 * The gas limit a batch is sent with, never an estimate: an estimate of calls allowed to fail only needs
 * the outer call not to revert, so an inner settle could run out of gas while the batch succeeds. One
 * settle on the real Outbox used 114,273 at 6 path levels, 21k of it the transaction's base, and each
 * level adds a 32-byte word and a hash.
 */
export function settleBatchGas(paths: readonly (readonly Hex[])[]): bigint {
	return paths.reduce((gas, path) => gas + 100_000n + 1_500n * BigInt(path.length), 30_000n)
}

/**
 * What a batch did for one ticket:
 * - `collected`: its `ExitSettled` is in the batch's transaction;
 * - `already`: another transaction settled it, read before the send or after;
 * - `refused`: the batch's simulation said its settle would fail, so it was left out;
 * - `failed`: it was sent and its settle did not pay, so it is still ready.
 */
export type SettleOutcome =
	| { kind: "collected"; tx: Hash }
	| { kind: "already"; tx: Hash }
	| { kind: "refused" }
	| { kind: "failed"; tx: Hash }

type Live = { i: number; t: ExitTicket; w: ExitProof }

function checkShape(tickets: readonly ExitTicket[]): void {
	const [first] = tickets
	const ids = new Set(tickets.map((t) => `${t.l2TxHash.toLowerCase()}:${t.messageIndexInTx}`))
	const onePayee = first !== undefined && tickets.every((t) => isAddressEqual(t.payee, first.payee))
	if (!onePayee || tickets.length > MAX_SETTLES || ids.size !== tickets.length)
		throw new RangeError(`a settle batch takes 1 to ${MAX_SETTLES} distinct tickets of one payee`)
}

const batchOf = (c: ExitContext, account: Account, live: readonly Live[]) => ({
	...settleBatchCall(
		c.deployment.portal,
		live.map((x) => settleData(x.t, x.w)),
	),
	account,
	gas: settleBatchGas(live.map((x) => x.w.path)),
	value: 0n,
})

/** Each ticket read just before the send: settled ones are outcomes already, ready ones go on. */
async function readTickets(c: ExitContext, tickets: readonly ExitTicket[], outcomes: SettleOutcome[]): Promise<Live[]> {
	const io = exitReads(c)
	const live: Live[] = []
	for (const [i, t] of tickets.entries()) {
		const s = await exitState(io, t)
		if (s.status === "proving") throw new BridgeClientError("EXIT_NOT_READY")
		if (s.status === "settled") outcomes[i] = { kind: "already", tx: s.tx }
		else live.push({ i, t, w: s.witness })
	}
	return live
}

/** The tickets whose settle passes a simulation of the batch at its own gas limit; each other one is read again. */
async function passing(c: ExitContext, account: Account, live: readonly Live[], outcomes: SettleOutcome[]): Promise<Live[]> {
	const { result } = await c.reader.simulateContract(batchOf(c, account, live))
	const io = exitReads(c)
	const kept: Live[] = []
	for (const [n, x] of live.entries()) {
		if (result[n]?.success) {
			kept.push(x)
			continue
		}
		const tx = await settledAt(io, x.t)
		outcomes[x.i] = tx ? { kind: "already", tx } : { kind: "refused" }
	}
	return kept
}

/** Each sent ticket's outcome from the portal's event for its exact pair, at or above the receipt's block. */
async function readOutcomes(c: ExitContext, sent: readonly Live[], hash: Hash, outcomes: SettleOutcome[]): Promise<void> {
	const receipt = await c.reader.waitForTransactionReceipt({ hash, timeout: c.timing.receiptTimeoutMs }).catch(() => null)
	// A receipt for another hash is the wallet's replacement of this send: what mined is not ours to judge.
	if (!receipt || receipt.transactionHash.toLowerCase() !== hash.toLowerCase())
		throw new BridgeClientError("UNCERTAIN", { l1TxHash: hash })
	const io = exitReads(c)
	for (const x of sent) {
		const tx = await settledAt(io, x.t, receipt.blockNumber).catch(() => undefined)
		if (tx === undefined) throw new BridgeClientError("UNCERTAIN", { l1TxHash: hash })
		if (tx === null) outcomes[x.i] = { kind: "failed", tx: hash }
		else outcomes[x.i] = { kind: tx.toLowerCase() === hash.toLowerCase() ? "collected" : "already", tx }
	}
}

/**
 * Settles `tickets` of one payee in one Multicall3 transaction from `l1`, with the gas limit
 * `settleBatchGas` gives and no value. Every ticket is read again just before the send, and the batch is
 * simulated at that limit first; what it would not pay is left out. Outcomes are in the order given.
 * @throws RangeError for anything but 1 to `MAX_SETTLES` distinct tickets of one payee, before any read
 * @throws BridgeClientError `STAGE_UNSUPPORTED` where Multicall3's pinned code is missing; `RPC_FAILED`
 * and `CHAIN_MISMATCH` as `settle`, and a refusal as the user's no; `EXIT_NOT_READY` while one has no
 * Outbox root; `UNCERTAIN` with `l1TxHash` when the send has no receipt of its own in time or a read
 * after it fails, and without one when the wallet's send fails any other way
 */
export async function settleBatch(c: ExitContext, tickets: readonly ExitTicket[], l1: WalletClient): Promise<SettleOutcome[]> {
	checkShape(tickets)
	if (c.deployment.maxBatch <= 1) throw new BridgeClientError("STAGE_UNSUPPORTED")
	const account = await settlingAccount(c, l1)
	const outcomes: SettleOutcome[] = []
	const live = await readTickets(c, tickets, outcomes)
	const sent = live.length === 0 ? [] : await passing(c, account, live, outcomes)
	if (sent.length === 0) return outcomes
	const chain = l1.chain ?? null
	const hash = await walletSend(() => l1.writeContract({ ...batchOf(c, account, sent), chain }))
	await readOutcomes(c, sent, hash, outcomes)
	return outcomes
}
