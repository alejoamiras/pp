import { nextBaseFee } from "@pp/pp-env/l1-fees"
import type { Address, Hash, PublicClient } from "viem"
import { errorName, GuardError } from "../errors"
import { assertTopUp, assertWithinLimits, type Plan } from "../funding"
import { report } from "./common"
import type { l1Sender } from "./wallet"

/** A top-up the send endpoint took must show on the read endpoint by then, or the run stops. */
const VISIBLE_WITHIN_MS = 60_000
const sleep = (ms: number) => new Promise<undefined>((r) => setTimeout(() => r(undefined), ms).unref())

/** `read`, made after the top-up `hash` to `to` was sent: its failure names that send and the error's class, not the endpoint's text. */
const afterSend = <T>(hash: Hash, to: Address, read: Promise<T>): Promise<T> =>
	read.catch((e: unknown) => {
		throw new Error(`the top-up ${hash} to ${to} was sent; a read after it failed: ${errorName(e)}`)
	})

/**
 * @throws GuardError `fees` when the next block's base fee, as the latest block implies it, is above `maxFeePerGas`,
 *   or the latest block lacks what that takes
 */
async function assertFeeHolds(l1: PublicClient, maxFeePerGas: bigint): Promise<void> {
	const { baseFeePerGas: base, gasUsed, gasLimit } = await l1.getBlock({ blockTag: "latest" })
	if (base == null || gasUsed == null || gasLimit == null)
		throw new GuardError("fees", "the latest block names no base fee, gas used or gas limit; the remaining top-ups are not sent")
	const next = nextBaseFee(base, gasUsed, gasLimit)
	if (next > maxFeePerGas)
		throw new GuardError(
			"fees",
			`the next block's base fee ${next} wei is above the top-ups' max fee ${maxFeePerGas} wei; the rest are not sent`,
		)
}

export type TopUpRun = {
	l1: PublicClient
	sender: ReturnType<typeof l1Sender>
	deployer: Address
	/** The deployer's balance when the plan was made, and the run's spending limit; `undefined` skips the live limits. */
	limits: { from: bigint; topUps: bigint } | undefined
	fees: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }
	/** The deployer's count at the plan's snapshot block: the first top-up's nonce, each next one's one more. */
	nonce: number
}

/**
 * Sends the plan's top-ups one at a time, each shown on the read endpoint and landed before the next.
 * Each is signed at the nonce its place in the plan gives it, never at a count read later: a transaction
 * of the deployer's that lands after the snapshot takes that nonce first, and the top-up fails at the send.
 * Each is signed at the plan's fee caps, and only while the next block's base fee, as the latest block implies it,
 * is within its max fee. A fee that rises after that check can still leave a top-up waiting, to land after the run
 * has stopped, at the caps it was signed with.
 * @throws GuardError `fees` before a top-up the base fee has risen past, `funds` before one past the limits;
 *   SendPathError for a top-up the send path did not admit; Error for one that never showed or landed
 */
export async function sendTopUps(plan: Plan, r: TopUpRun): Promise<void> {
	const { wallet, path } = r.sender
	let sent = 0n
	let nonce = r.nonce
	for (const s of plan.sends) {
		const roles = s.roles.join(" ")
		if (s.amount === 0n) {
			report("funded", { roles, address: s.address, balanceBefore: s.balance, sent: 0n })
			continue
		}
		await assertFeeHolds(r.l1, r.fees.maxFeePerGas)
		const gasCost = s.transferGas * r.fees.maxFeePerGas
		if (r.limits !== undefined) {
			const now = await r.l1.getBalance({ address: r.deployer })
			assertWithinLimits({ start: r.limits.from, now, sent, amount: s.amount, gasCost, limit: r.limits.topUps })
		}
		const hash = await wallet.sendTransaction({
			to: s.address,
			value: s.amount,
			chain: wallet.chain,
			gas: s.transferGas,
			nonce,
			...r.fees,
		})
		nonce++
		sent += s.amount + gasCost
		const accepted = Date.now()
		const visibleMs = await afterSend(hash, s.address, Promise.race([path.visible(hash), sleep(VISIBLE_WITHIN_MS)]))
		if (visibleMs === undefined)
			throw new Error(`the top-up ${hash} to ${s.address} did not show on the read endpoint within ${VISIBLE_WITHIN_MS / 1000} s`)
		assertTopUp(await afterSend(hash, s.address, r.l1.waitForTransactionReceipt({ hash, timeout: 600_000 })), hash, r.deployer)
		report("funded", {
			roles,
			address: s.address,
			balanceBefore: s.balance,
			sent: s.amount,
			txHash: hash,
			visibleS: (visibleMs / 1000).toFixed(1),
			receiptS: ((Date.now() - accepted) / 1000).toFixed(1),
		})
	}
}
