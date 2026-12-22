import { journalTo } from "@pp/pp-env/send-log"
import { type Address, formatEther, type Hex, type PublicClient } from "viem"
import { fundingPlan, limitBreach, type Recipient, recipientsOf, type SnapshotCounts, staleSnapshot } from "../funding"
import { GuardError, type Mode } from "../guards"
import type { TestnetDeployment } from "../schema"
import { report, sendLogPath } from "./common"
import { sendTopUps } from "./top-ups"
import { l1Sender } from "./wallet"

/** `l1` reads the plan's state and signs nothing; `send` is the send endpoint, read for its pending count only. */
export type FundClients = { l1: PublicClient; send: PublicClient }

/** `topUpLimit`: the run's spending limit in wei, {@link topUpLimitOf}'s. */
export type FundOptions = { quote: boolean; topUpLimit: bigint }

/**
 * Every balance the plan needs and the deployer's count, at one block, then the deployer's pending count
 * on each endpoint, read after it so a transaction that lands in between shows as pending.
 */
async function readState(c: FundClients, deployer: Address, recipients: readonly Recipient[]) {
	const block = await c.l1.getBlockNumber()
	const at = { blockNumber: block }
	const [fees, deployerBalance, atSnapshot, ...balances] = await Promise.all([
		c.l1.estimateFeesPerGas(),
		c.l1.getBalance({ address: deployer, ...at }),
		c.l1.getTransactionCount({ address: deployer, ...at }),
		...recipients.map((r) => c.l1.getBalance({ address: r.address, ...at })),
	])
	const [pendingRead, pendingSend] = await Promise.all(
		[c.l1, c.send].map((x) => x.getTransactionCount({ address: deployer, blockTag: "pending" })),
	)
	const counts: SnapshotCounts = { block, atSnapshot, pendingRead: pendingRead as number, pendingSend: pendingSend as number }
	return { fees, deployerBalance, balances: balances as bigint[], counts }
}

/** The plan at today's fees, and whether it fits the run's limits, reported as `funding-need` and `funding-quote` lines. */
async function quote(d: TestnetDeployment & { expected: NonNullable<TestnetDeployment["expected"]> }, c: FundClients, o: FundOptions) {
	const deployer = d.expected.l1Deployer
	const recipients = recipientsOf(d.expected, d.pool !== undefined || d.bridge !== undefined)
	const { fees, deployerBalance, balances, counts } = await readState(c, deployer, recipients)
	// A nonzero value, so a transfer to an account that does not exist yet is priced as the one creating it.
	const transferGas = await Promise.all(recipients.map((r) => c.l1.estimateGas({ account: deployer, to: r.address, value: 1n })))
	const plan = fundingPlan(
		deployer,
		recipients.map((r, i) => ({ ...r, balance: balances[i] as bigint, transferGas: transferGas[i] as bigint })),
		fees.maxFeePerGas,
	)
	const short = plan.total > deployerBalance ? plan.total - deployerBalance : 0n
	const topUps = plan.sends.reduce((t, s) => t + s.amount, 0n)
	const spend = { start: deployerBalance, now: deployerBalance, sent: 0n, amount: topUps, gasCost: plan.transferGas }
	const breach = limitBreach({ ...spend, limit: o.topUpLimit })
	const stale = staleSnapshot(counts)
	for (const s of plan.sends)
		report("funding-need", { roles: s.roles.join(","), address: s.address, balance: s.balance, need: s.need, topUp: s.amount })
	report("funding-quote", {
		deployer,
		deployerBalance,
		snapshotBlock: counts.block,
		snapshot: stale ? `stale: ${stale}` : "holds every known transaction",
		deployerNeed: plan.deployerNeed,
		total: plan.total,
		transferGas: plan.transferGas,
		short,
		shortEth: formatEther(short),
		topUps,
		topUpLimit: o.topUpLimit,
		limits: breach ? `exceeded: ${breach}` : "within",
	})
	return { deployer, plan, fees, deployerBalance, counts, short, stale, breach }
}

/**
 * `fund`'s run after the file and chain checks: the quote, then, unless `o.quote`, every refusal the plan
 * allows before `loadKey` is called, then the top-ups. A live run holds each top-up to the limits again;
 * a fork run funds fresh keys from the fork's own ETH, so its limits show in the quote only.
 * @throws GuardError `funds` for a stale snapshot, a deployer short of the plan, or a live plan past the
 *   limits, each before `loadKey`; and what {@link sendTopUps} throws
 */
export async function fundRun(
	d: TestnetDeployment & { expected: NonNullable<TestnetDeployment["expected"]> },
	mode: Mode,
	o: FundOptions,
	c: FundClients,
	loadKey: () => Hex,
): Promise<void> {
	const q = await quote(d, c, o)
	if (o.quote) return
	if (q.stale) throw new GuardError("funds", q.stale)
	if (q.short > 0n) throw new GuardError("funds", `the deployer ${q.deployer} needs ${formatEther(q.short)} ETH more before funding`)
	const live = mode.kind === "live"
	if (live && q.breach) throw new GuardError("funds", q.breach)
	const sender = l1Sender(d, loadKey(), "L1 deployer", q.deployer, journalTo(sendLogPath(d, "fund", mode)))
	try {
		const caps = { maxFeePerGas: q.fees.maxFeePerGas, maxPriorityFeePerGas: q.fees.maxPriorityFeePerGas }
		const limits = live ? { from: q.deployerBalance, topUps: o.topUpLimit } : undefined
		await sendTopUps(q.plan, { l1: c.l1, sender, deployer: q.deployer, limits, fees: caps, nonce: q.counts.atSnapshot })
	} finally {
		sender.path.close()
	}
}
