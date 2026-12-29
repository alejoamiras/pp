import { SETTLE_REFUSALS } from "@pp/tee-policy/refusals"
import type { Account, Hash, Hex, WalletClient } from "viem"
import { isAddressEqual } from "viem"
import { BridgeClientError } from "./errors"
import { exitState, settledAllAt, settledAt } from "./exits"
import {
	type Cosign,
	cosignFor,
	type ExitContext,
	type ExitProof,
	exitReads,
	namedReceipt,
	settleData,
	settlingAccount,
	walletSend,
} from "./exits-chain"
import { MAX_SETTLES, settleBatchCall } from "./multicall"
import { PolicySignerRefused } from "./policy-signer"
import { SettleRequestError, type SettleRequestFailure } from "./settle-request-error"
import type { ExitTicket } from "./types"

/**
 * The gas limit a batch is sent with, never an estimate: an estimate of calls allowed to fail only needs
 * the outer call not to revert, so an inner settle could run out of gas while the batch succeeds. On
 * Aztec's deployed Outbox and Multicall3, a one-ticket batch whose settle has every account and slot cold,
 * paid in a proxied token that reads a pause flag and two blocklist entries, needs a limit of 224.9k at
 * one path level plus about 1.8k a level for a ragequit, a public exit about 1k less; its first write of
 * an exit id is about 22k of that. This limit leaves 27k or more over that at any depth. Later tickets of
 * one payee find most of it warm.
 */
export function settleBatchGas(paths: readonly (readonly Hex[])[]): bigint {
	return paths.reduce((gas, path) => gas + 210_000n + 2_000n * BigInt(path.length), 40_000n)
}

/**
 * What a batch did for one ticket:
 * - `collected`: its `ExitSettled` is in the batch's transaction;
 * - `already`: another transaction settled it, read before the send or after;
 * - `refused`: it was left out: the batch's simulation said its settle would fail, its own co-signature
 *   was refused (`isTicketFailure`), or it is still proving;
 * - `failed`: it was sent, the batch's transaction is on the chain, and its exit id is unpaid at the
 *   receipt's block;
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

type Live = { i: number; t: ExitTicket; w: ExitProof; cosign: Cosign }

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
		live.map((x) => settleData(x.t, x.w, x.cosign)),
	),
	account,
	gas: settleBatchGas(live.map((x) => x.w.path)),
	value: 0n,
})

const same = (a: Hash, b: Hash) => a.toLowerCase() === b.toLowerCase()

/**
 * The settle-request failures that are one ticket's own: its transaction's S1, or a part of its request the chains
 * do not hold for it yet. The node's (`TX_NOT_FOUND`, `MESSAGE_MISMATCH`, `NODE_INCONSISTENT`) could meet every ticket.
 */
const TICKET_REQUEST_FAILURES: ReadonlySet<SettleRequestFailure> = new Set<SettleRequestFailure>([
	"NOT_IN_ARCHIVE",
	"S1_MISSING",
	"S1_MANY",
	"S1_MALFORMED",
	"S1_INVALID",
	"ANCHOR_NOT_IN_ARCHIVE",
	"SIGNER_UNREGISTERED",
	"REGISTRATION_NOT_IN_ARCHIVE",
])
const POLICY_REFUSALS: ReadonlySet<string> = new Set(SETTLE_REFUSALS)

/**
 * Whether `err`, from co-signing one ticket, is that ticket's own: its settle request's failure or the policy's refusal
 * of it, which anyone can cause with an exit of their own to the payee. Any other failure (the signer unreachable,
 * busy or at its limit, an answer that is no co-signature, a read) stops the whole batch.
 */
export const isTicketFailure = (err: unknown): boolean =>
	(err instanceof SettleRequestError && TICKET_REQUEST_FAILURES.has(err.code)) ||
	(err instanceof PolicySignerRefused && POLICY_REFUSALS.has(err.code))

/**
 * Each ticket read just before the send: settled ones are outcomes already, ready ones are co-signed and go on, and
 * one still proving or whose co-signature is refused for it alone is left out. Reads at different headers can name
 * one leaf for two tickets. `passing` is what sends at most one settle per leaf: its simulation runs the settles in
 * order, so only the one that still pays there passes.
 * @throws the first failure, in ticket order, that is not one ticket's own (`isTicketFailure`)
 */
async function readTickets(c: ExitContext, tickets: readonly ExitTicket[], outcomes: SettleOutcome[]): Promise<Live[]> {
	const io = exitReads(c)
	const ready: Omit<Live, "cosign">[] = []
	for (const [i, t] of tickets.entries()) {
		const s = await exitState(io, t)
		if (s.status === "proving") outcomes[i] = { kind: "refused" }
		else if (s.status === "settled") outcomes[i] = { kind: "already", tx: s.tx }
		else ready.push({ i, t, w: s.witness })
	}
	const cosigns = await Promise.allSettled(ready.map((x) => cosignFor(c, x.t, x.w)))
	const fatal = cosigns.find((r) => r.status === "rejected" && !isTicketFailure(r.reason))
	if (fatal?.status === "rejected") throw fatal.reason
	return ready.flatMap((x, n) => {
		const r = cosigns[n] as PromiseSettledResult<Cosign>
		if (r.status === "fulfilled") return [{ ...x, cosign: r.value }]
		outcomes[x.i] = { kind: "refused" }
		return []
	})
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
 * Each sent ticket's outcome, every read at the receipt's own block, which must still be canonical
 * after: a read of another branch, even from one backend of a balanced endpoint, cannot tell an unpaid
 * ticket from one whose transaction has yet to mine there. A replacement's receipt can show a ticket
 * paid, never one unpaid.
 */
async function readOutcomes(c: ExitContext, sent: readonly Live[], hash: Hash, outcomes: SettleOutcome[]): Promise<void> {
	const receipt = await namedReceipt(c, hash)
	const at = receipt ? { number: receipt.blockNumber, hash: receipt.blockHash } : null
	const tickets = sent.map((x) => x.t)
	const reads = at ? await settledAllAt(exitReads(c), tickets, at).catch(() => null) : null
	const replaced = receipt !== null && !same(receipt.transactionHash, hash)
	for (const [n, x] of sent.entries()) {
		const r = reads?.[n]
		if (r?.tx) outcomes[x.i] = { kind: same(r.tx, hash) ? "collected" : "already", tx: r.tx }
		else if (r && !r.paid && !replaced) outcomes[x.i] = { kind: "failed", tx: hash }
		else outcomes[x.i] = { kind: "uncertain", tx: hash }
	}
}

/**
 * Settles `tickets` of one payee in one Multicall3 transaction from `l1`, with the gas limit
 * `settleBatchGas` gives and no value. Every ticket is read again just before the send, and the batch is
 * simulated at that limit first; what it would not pay is left out. `onPlan` hears what goes into the
 * transaction just before the wallet is asked to sign it. Outcomes are in the order given; once the
 * transaction is broadcast, every sent ticket gets one. `tickets` is read again after awaits, so it must
 * not change during the call; `BridgeClient.settleBatch` copies it at its call.
 * @throws RangeError for anything but 1 to `MAX_SETTLES` distinct tickets of one payee, before any read
 * @throws BridgeClientError `STAGE_UNSUPPORTED` where Multicall3's pinned code is missing; `RPC_FAILED`
 * and `CHAIN_MISMATCH` as `settle`, for the user's no and a send that went nowhere among others;
 * `UNCERTAIN`, without `l1TxHash`, when the wallet's send fails any other way; `COSIGNER_MISSING`
 * when one is ready and the context has no cosigner; and a co-signing failure that is not one ticket's
 * own, before anything is sent
 */
export async function settleBatch(
	c: ExitContext,
	tickets: readonly ExitTicket[],
	l1: WalletClient,
	onPlan?: (plan: readonly SettlePlan[]) => void,
): Promise<SettleOutcome[]> {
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
