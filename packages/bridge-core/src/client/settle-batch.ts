import type { Account, Hash, Hex, TransactionReceipt, WalletClient } from "viem"
import { isAddressEqual } from "viem"
import { BridgeClientError } from "./errors"
import { exitState, settledAllAt, settledAt } from "./exits"
import { type ExitContext, type ExitProof, exitReads, settleData, settlingAccount, walletSend } from "./exits-chain"
import { MAX_SETTLES, settleBatchCall } from "./multicall"
import type { ExitTicket } from "./types"

/**
 * The gas limit a batch is sent with, never an estimate: an estimate of calls allowed to fail only needs
 * the outer call not to revert, so an inner settle could run out of gas while the batch succeeds. One
 * settle on the real Outbox used 114,273 at 6 path levels with a fresh bitmap word, 21k of it the
 * transaction's base. Each ticket gets 130k plus 2k a level, which covers that settle, a fresh payee's
 * first balance write (20k more), its calldata and the 1/64 that each call holds back.
 */
export function settleBatchGas(paths: readonly (readonly Hex[])[]): bigint {
	return paths.reduce((gas, path) => gas + 130_000n + 2_000n * BigInt(path.length), 40_000n)
}

/**
 * What a batch did for one ticket:
 * - `collected`: its `ExitSettled` is in the batch's transaction;
 * - `already`: another transaction settled it, read before the send or after;
 * - `refused`: the batch's simulation said its settle would fail, so it was left out;
 * - `failed`: it was sent, the batch's transaction is on the chain, and its settle did not pay, so it
 *   is still ready;
 * - `uncertain`: it was sent and whether it paid is unknown: the batch had no receipt of its own in
 *   time, a read after it failed, or the receipt's block left the chain.
 */
export type SettleOutcome =
	| { kind: "collected"; tx: Hash }
	| { kind: "already"; tx: Hash }
	| { kind: "refused" }
	| { kind: "failed"; tx: Hash }
	| { kind: "uncertain"; tx: Hash }

/** Each ticket's place in the batch about to be signed: in it, or already an outcome. */
export type SettlePlan = { kind: "sending" } | Extract<SettleOutcome, { kind: "already" | "refused" }>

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

const same = (a: Hash, b: Hash) => a.toLowerCase() === b.toLowerCase()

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

/**
 * The batch whose every settle passes a simulation of exactly that batch at its own gas limit: each
 * failing one is read again and left out, and what remains is simulated again.
 */
async function passing(c: ExitContext, account: Account, live: readonly Live[], outcomes: SettleOutcome[]): Promise<Live[]> {
	const io = exitReads(c)
	let batch = [...live]
	while (batch.length > 0) {
		const { result } = await c.reader.simulateContract(batchOf(c, account, batch))
		const kept = batch.filter((_, n) => result[n]?.success)
		if (kept.length === batch.length) return batch
		for (const x of batch.filter((_, n) => !result[n]?.success)) {
			const tx = await settledAt(io, x.t)
			outcomes[x.i] = tx ? { kind: "already", tx } : { kind: "refused" }
		}
		batch = kept
	}
	return batch
}

/**
 * Every sent ticket read at one header at or above the receipt's block, and the receipt's block still
 * canonical after: reads on another branch than the receipt's cannot tell an unpaid ticket from one
 * that has yet to mine.
 */
async function readsAt(c: ExitContext, sent: readonly Live[], receipt: Pick<TransactionReceipt, "blockNumber" | "blockHash">) {
	const io = exitReads(c)
	const reads = await settledAllAt(
		io,
		sent.map((x) => x.t),
		receipt.blockNumber,
	)
	await io.holds({ number: receipt.blockNumber, hash: receipt.blockHash })
	return reads
}

/** Each sent ticket's outcome; a replacement's receipt can show a ticket paid, never one unpaid. */
async function readOutcomes(c: ExitContext, sent: readonly Live[], hash: Hash, outcomes: SettleOutcome[]): Promise<void> {
	const receipt = await c.reader.waitForTransactionReceipt({ hash, timeout: c.timing.receiptTimeoutMs }).catch(() => null)
	const reads = receipt ? await readsAt(c, sent, receipt).catch(() => null) : null
	const replaced = receipt !== null && !same(receipt.transactionHash, hash)
	for (const [n, x] of sent.entries()) {
		const r = reads?.[n]
		if (r?.tx) outcomes[x.i] = { kind: same(r.tx, hash) ? "collected" : "already", tx: r.tx }
		else if (r && !r.consumed && !replaced) outcomes[x.i] = { kind: "failed", tx: hash }
		else outcomes[x.i] = { kind: "uncertain", tx: hash }
	}
}

/**
 * Settles `tickets` of one payee in one Multicall3 transaction from `l1`, with the gas limit
 * `settleBatchGas` gives and no value. Every ticket is read again just before the send, and the batch is
 * simulated at that limit first; what it would not pay is left out. `onPlan` hears what goes into the
 * transaction just before the wallet is asked to sign it. Outcomes are in the order given; once the
 * transaction is broadcast, every sent ticket gets one.
 * @throws RangeError for anything but 1 to `MAX_SETTLES` distinct tickets of one payee, before any read
 * @throws BridgeClientError `STAGE_UNSUPPORTED` where Multicall3's pinned code is missing; `RPC_FAILED`
 * and `CHAIN_MISMATCH` as `settle`, and a refusal as the user's no; `EXIT_NOT_READY` while one has no
 * Outbox root; `UNCERTAIN`, without `l1TxHash`, when the wallet's send fails any other way
 */
export async function settleBatch(
	c: ExitContext,
	given: readonly ExitTicket[],
	l1: WalletClient,
	onPlan?: (plan: readonly SettlePlan[]) => void,
): Promise<SettleOutcome[]> {
	// A copy: the caller's array is read again after awaits, when it may hold other tickets.
	const tickets = given.map((t) => ({ ...t }))
	checkShape(tickets)
	if (c.deployment.maxBatch <= 1) throw new BridgeClientError("STAGE_UNSUPPORTED")
	const account = await settlingAccount(c, l1)
	const outcomes: SettleOutcome[] = []
	const live = await readTickets(c, tickets, outcomes)
	const sent = live.length === 0 ? [] : await passing(c, account, live, outcomes)
	if (sent.length === 0) return outcomes
	onPlan?.(tickets.map((_, i) => (outcomes[i] as SettlePlan | undefined) ?? { kind: "sending" }))
	const chain = l1.chain ?? null
	const hash = await walletSend(() => l1.writeContract({ ...batchOf(c, account, sent), chain }))
	await readOutcomes(c, sent, hash, outcomes)
	return outcomes
}
