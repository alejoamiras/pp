import { TxHash } from "@aztec-labs/stdlib/tx"
import { type ExitTicket, PROCESSOR_PORTAL_ABI, PUBLIC_CHAIN_TIMING, ticketExitId } from "@pp/bridge-core"
import { s1In } from "@pp/bridge-core/settle-request"
import { receiptFor } from "@pp/bridge-core/tx-effect"
import { s1Signer } from "@pp/bridge-core/validity-request"
import { type Address, erc20Abi, type Hex, isAddressEqual } from "viem"
import { report } from "../cli/common"
import { CanaryError } from "../report"
import type { ExitContext } from "./context"
import { checkAfterSettle, refusesSecondPayment } from "./cosign-checks"
import { epochProofDeadline } from "./deadline"
import { EPOCH_PROOF_POLL_MS, exitIo, settleEach, ticketsOf, waitEpochProof } from "./exits"
import { rereadUntil } from "./poll"

/** Ticket reads after the burns before a burn without its ticket counts as a failure; the node indexes logs after the receipt. */
const TICKET_READS = 15
const TICKET_PAUSE_MS = 4_000
/** The pause between reads of a burn's effect after a node fault, which up to `MAX_FAULTS` in a row absorb. */
const EFFECT_PAUSE_MS = 3_000

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * Each of the context's burns' tickets, once every burn shows one. Reads from the first burn's block
 * when every burn's block is known.
 * @throws CanaryError `TICKET_NOT_FOUND` naming the burns still without one after `TICKET_READS` reads
 */
export async function burnTickets(c: ExitContext, reads = TICKET_READS): Promise<ExitTicket[]> {
	const blocks = c.burns.map((b) => b.block)
	const fromBlock = blocks.every((b) => b !== undefined) ? BigInt(Math.min(...(blocks as number[]))) : undefined
	for (let i = 1; ; i++) {
		const all = await c.client.exitTickets({ payee: c.payee, ...(fromBlock === undefined ? {} : { fromBlock }) })
		const { found, missing } = ticketsOf(c.burns, all, c.payee)
		if (!missing.length) return found
		if (i >= reads) throw new CanaryError("FAILED", "TICKET_NOT_FOUND", `no exit ticket to ${c.payee} from L2 tx ${missing.join(", ")}`)
		await sleep(TICKET_PAUSE_MS)
	}
}

/**
 * The enclave key that signed the S1 `t`'s burn published, read from the burn's effect.
 * @throws CanaryError `S1_MISSING` when the node serves no effect for it or it published no S1 whose signature verifies
 *   under the key it names;
 *   `READ_FAULT` after more than `MAX_FAULTS` failed reads in a row
 */
async function s1SignerOf(c: ExitContext, t: ExitTicket): Promise<Address> {
	const effect = await rereadUntil({
		read: async () => (await receiptFor(c.node, TxHash.fromString(t.l2TxHash)))?.txEffect,
		done: () => true,
		over: () => true,
		pauseMs: EFFECT_PAUSE_MS,
		errorClass: "S1_MISSING",
		what: `the node serves no effect for L2 tx ${t.l2TxHash}`,
		log: c.log,
	})
	if (!effect) throw new CanaryError("FAILED", "S1_MISSING", `the node serves no effect for L2 tx ${t.l2TxHash}`)
	const signer = s1Signer(await s1In(effect, c.d.bridge.token as Hex))
	if (!signer) throw new CanaryError("FAILED", "S1_MISSING", `L2 tx ${t.l2TxHash}'s S1 verifies under no key it names`)
	return signer.address as Address
}

/** The owner's balance of the generation's asset. */
export const ownerBalance = (c: Pick<ExitContext, "l1" | "d" | "payee">) =>
	c.l1.readContract({ address: c.d.pool.asset, abi: erc20Abi, functionName: "balanceOf", args: [c.payee] })

/**
 * Names the burns `tickets` cover and the enclave key that signed each one's S1, which must be `s1From` when given,
 * then waits for an Outbox root to cover every ticket at L1's finalized block, within one shared budget or up to
 * `--until` less the settles' reserve, then settles each with the enclave's co-signature.
 * Each settle's checks (`checkingSender` before the send, `checkAfterSettle` after it) must all have run; each settled
 * burn enters the report, with what they saw, as it settles. At least one settle's replay must be refused as a second
 * payment, not only stopped by the paid-out reserve.
 * @throws CanaryError `S1_SIGNER` before any wait when another key than `s1From` signed a burn's S1;
 *   `SETTLED_UNCHECKED` for a ticket settled by a transaction no checked send of this run returned;
 *   `COSIGN_CHECK` when no settle's replay was refused as a second payment
 */
export async function epochThenSettle(c: ExitContext, tickets: readonly ExitTicket[], s1From?: Address): Promise<void> {
	report("tickets", { burns: tickets.map((t) => t.l2TxHash).join(" ") })
	const s1Signers = new Map<string, Address>()
	for (const t of tickets) {
		const s1 = await s1SignerOf(c, t)
		if (s1From && !isAddressEqual(s1, s1From))
			throw new CanaryError("FAILED", "S1_SIGNER", `L2 tx ${t.l2TxHash}'s S1 was signed by ${s1}, not by --signer's ${s1From}`)
		s1Signers.set(t.l2TxHash.toLowerCase(), s1)
	}
	await c.report.step("epochProof", async () => {
		const t0 = performance.now()
		const deadline = epochProofDeadline(c.until, c.epochProofBudgetMs)
		const io = exitIo(c.node, c.client)
		for (const t of tickets) await waitEpochProof(io, t, { deadline, pollMs: EPOCH_PROOF_POLL_MS, log: c.log })
		c.report.wait("epochProof", performance.now() - t0)
	})
	const io = {
		// The client reports any error from a send as UNCERTAIN; a settle its checks refused was never sent.
		settle: (t: ExitTicket) =>
			c.client.settle(t, c.sender).catch((e: unknown) => {
				throw c.refused.get(ticketExitId(t).toLowerCase()) ?? e
			}),
		receipt: (hash: `0x${string}`) => c.l1.waitForTransactionReceipt({ hash, timeout: PUBLIC_CHAIN_TIMING.receiptTimeoutMs }),
	}
	const from = c.sender.account.address
	// Smallest first: the reserve the later burns hold then covers the first settle's replay, which reaches the Outbox.
	const ordered = [...tickets].sort((a, b) => (a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : 0))
	let refused = false
	await c.report.step("settle", () =>
		settleEach(io, c.d.bridge.portal, ordered, async (t, l1TxHash, receipt) => {
			const exitId = ticketExitId(t)
			const seen = c.seen.get(exitId.toLowerCase())
			// The receipt wait returns a replacement's receipt when one took the send's nonce: that is not what was checked.
			const checked = receipt.transactionHash.toLowerCase() === l1TxHash.toLowerCase()
			if (!checked || !seen?.sent.some((h) => h.toLowerCase() === l1TxHash.toLowerCase()))
				throw new CanaryError("FAILED", "SETTLED_UNCHECKED", `L2 tx ${t.l2TxHash} settled in ${l1TxHash} without this run's checks`)
			const { replay, replayNote } = await checkAfterSettle(c.l1, from, c.target, t, seen, receipt)
			refused ||= refusesSecondPayment(replay)
			c.settled.add(t.l2TxHash.toLowerCase())
			const entry = {
				l2TxHash: t.l2TxHash,
				exitId,
				l1TxHash,
				amount: t.amount,
				s1Signer: s1Signers.get(t.l2TxHash.toLowerCase()),
				cosigner: seen.cosigner,
				checkpoint: seen.checkpoint,
				otherCheckpointSigner: seen.otherCheckpoint,
				unregisteredSigner: seen.unregistered,
				replay,
				replayNote,
			}
			c.report.push("settles", entry)
			c.report.flush()
			report("settled", { l2TxHash: t.l2TxHash, l1TxHash, amount: t.amount, cosigner: seen.cosigner })
		}),
	)
	if (ordered.length && !refused)
		throw new CanaryError("FAILED", "COSIGN_CHECK", "no settle's replay met the Outbox's or the portal's refusal of a second payment")
}

/**
 * The portal's `exitPaid` for `t` at L1's finalized block, which no reorg undoes; a burn paid since stays open, and its
 * settle fails `SETTLED_UNCHECKED` until a later `--settle` finds it final. No node read, so a node fault stays the
 * epoch-proof poll's to absorb.
 */
const paidOnL1 = (c: Pick<ExitContext, "l1" | "d">, t: ExitTicket) =>
	c.l1.readContract({
		address: c.d.bridge.portal,
		abi: PROCESSOR_PORTAL_ABI,
		functionName: "exitPaid",
		args: [ticketExitId(t)],
		blockTag: "finalized",
	})

/**
 * The tickets still to pay. Each one the portal already paid as this run starts is named "paid before this run" with its
 * amount, entered in the report apart from the settles this run checks, and skipped: an earlier run stopped between its
 * send and its checks would otherwise strand the burns listed after it.
 */
async function skipPaidBefore(c: ExitContext, tickets: readonly ExitTicket[]): Promise<ExitTicket[]> {
	const open: ExitTicket[] = []
	for (const t of tickets) {
		if (!(await paidOnL1(c, t))) {
			open.push(t)
			continue
		}
		c.settled.add(t.l2TxHash.toLowerCase())
		c.report.push("paidBefore", { l2TxHash: t.l2TxHash, amount: t.amount, exitId: ticketExitId(t) })
		c.log(`L2 tx ${t.l2TxHash} was paid before this run (${t.amount}); skipping it`)
		report("paidBefore", { l2TxHash: t.l2TxHash, amount: t.amount })
	}
	c.report.flush()
	return open
}

/**
 * `canary --settle`: every listed burn's ticket to the canary owner, settled once an Outbox root covers each, with the
 * same checks as a run's, and the owner's balance delta over these settles against what they paid. A listed burn with
 * no ticket does not hold up the others: it stays unsettled, and is named after. A ticket already paid as the run
 * starts is skipped and never counts as checked; one this run settles without its checks still fails.
 * @throws CanaryError `BALANCE_DELTA`; `TICKET_NOT_FOUND` after the settles, naming each listed burn without a ticket;
 *   `PAID_BEFORE` when every listed burn with a ticket was paid before the run, so it checked none
 */
export async function settleListed(c: ExitContext): Promise<void> {
	const { found, missing } = ticketsOf(c.burns, await c.client.exitTickets({ payee: c.payee }), c.payee)
	if (missing.length) c.log(`no exit ticket from L2 tx ${missing.join(", ")}; settling the other ${found.length}`)
	const open = await skipPaidBefore(c, found)
	const before = await ownerBalance(c)
	if (open.length) await epochThenSettle(c, open)
	const delta = (await ownerBalance(c)) - before
	const paid = open.reduce((s, t) => s + t.amount, 0n)
	c.report.set("balanceDelta", delta)
	if (delta !== paid) throw new CanaryError("FAILED", "BALANCE_DELTA", `the owner received ${delta}, the settles paid ${paid}`)
	if (missing.length) throw new CanaryError("FAILED", "TICKET_NOT_FOUND", `no exit ticket to ${c.payee} from L2 tx ${missing.join(", ")}`)
	if (found.length && !open.length)
		throw new CanaryError(
			"PAID_BEFORE",
			"PAID_BEFORE",
			`every listed burn with a ticket was paid before this run, so none was settled and checked here: ${found.map((t) => t.l2TxHash).join(", ")}`,
		)
}
