/**
 * The canary's request: the holder opens a payment request to itself and pays it from its public balance, as
 * any payer would. The paid note carries the label the birth intake derives from the payment alone, so a root
 * that approves it shows the bot's own derivation working on the live network.
 */
import type { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import type { AztecNode } from "@aztec-labs/stdlib/interfaces/client"
import type { TxHash } from "@aztec-labs/stdlib/tx"
import { eventMeta } from "@pp/asp-bot"
import type { ProvenTx } from "@pp/bridge-core/account"
import { labelledTokenArtifact } from "@pp/bridge-core/artifacts"
import { publicEventsPage } from "@pp/bridge-core/public-events"
import { report } from "../cli/common"
import { CanaryError } from "../report"
import type { OpenedRequest } from "../token"
import { REQUEST_AMOUNT } from "./amounts"
import type { CanaryContext } from "./context"
import { type Holder, landed, proveAndLand, sendProven, until, waitApproved } from "./l2"

/** One `RequestPaid` log, its addresses as integers. */
export type PaidLog = { commitment: bigint; payer: bigint; amount: bigint; ephX: bigint; intake: bigint }

/** Seconds from a proof's anchor to its expiry. */
export const expiryOffset = (p: ProvenTx): bigint => p.tx.data.expirationTimestamp - p.anchor.timestamp

/**
 * Every way a self-paid request differs from what the run sent, none when it matches: an opening must expire as
 * far past its anchor as a payment does, so the two look alike on chain, and the paying tx must log exactly one
 * `RequestPaid`, for the code, from the holder, of `REQUEST_AMOUNT`, under the file's intake.
 */
export function requestProblems(x: {
	code: OpenedRequest
	holder: bigint
	intake: bigint
	offsets: { opening: bigint; payment: bigint }
	logs: PaidLog[]
}): string[] {
	const out: string[] = []
	const { opening, payment } = x.offsets
	if (opening !== payment) out.push(`the opening expires ${opening} s after its anchor, the payment ${payment} s`)
	if (x.logs.length !== 1) return [...out, `the payment logged ${x.logs.length} RequestPaid events`]
	const log = x.logs[0] as PaidLog
	const want: PaidLog = { commitment: x.code.commitment, payer: x.holder, amount: REQUEST_AMOUNT, ephX: x.code.ephX, intake: x.intake }
	for (const k of Object.keys(want) as (keyof PaidLog)[])
		if (log[k] !== want[k]) out.push(`RequestPaid's ${k} is ${log[k]}, not ${want[k]}`)
	return out
}

/** The `RequestPaid` logs `token` wrote in `txHash`. */
async function paidLogs(node: AztecNode, token: AztecAddress, txHash: TxHash): Promise<PaidLog[]> {
	type Raw = { commitment: bigint; payer: AztecAddress; amount: bigint; eph_x: bigint; intake: AztecAddress }
	const meta = await eventMeta(labelledTokenArtifact, "RequestPaid")
	const { events } = await publicEventsPage<Raw>(node, meta, { contractAddress: token, txHash })
	return events.map(({ event: e }) => ({
		commitment: BigInt(e.commitment),
		payer: e.payer.toBigInt(),
		amount: BigInt(e.amount),
		ephX: BigInt(e.eph_x),
		intake: e.intake.toBigInt(),
	}))
}

/**
 * Opens a request to the holder, pays `REQUEST_AMOUNT` into it from the holder's public balance, waits for the paid
 * public note in the wallet and for a root that approves its label, then unshields the note back to the public balance.
 * @throws CanaryError `REQUEST_PAID` when `requestProblems` finds any; `NOTES_NOT_SYNCED` or `BIRTH_ROOT_TIMEOUT`
 *   when the wallet or the bot never catches up
 */
export async function payOwnRequest(c: CanaryContext, h: Holder): Promise<void> {
	const t0 = performance.now()
	const opening = await h.account.prove(await h.token.openRequest())
	landed(await sendProven(c, "openRequest", opening, performance.now() - t0), "openRequest")
	const opened = opening.txHash.toString()
	const rows = await until(
		() => h.token.requests(),
		(rs) => rs.some((r) => r.txHash === opened),
		"NOTES_NOT_SYNCED",
		"the opened request never showed in the wallet",
	)
	const code = rows.find((r) => r.txHash === opened) as OpenedRequest
	const t1 = performance.now()
	const payment = await h.account.prove(await h.token.payRequest(code, REQUEST_AMOUNT))
	landed(await sendProven(c, "payRequest", payment, performance.now() - t1), "payRequest")
	const problems = requestProblems({
		code,
		holder: h.account.address.toBigInt(),
		intake: BigInt(c.d.expected.birthIntake),
		offsets: { opening: expiryOffset(opening), payment: expiryOffset(payment) },
		logs: await paidLogs(c.node, h.device.token, payment.txHash),
	})
	if (problems.length) throw new CanaryError("FAILED", "REQUEST_PAID", problems.join("; "))
	report("request-paid", { label: code.label, txHash: payment.txHash.toString(), expiryOffsetSec: expiryOffset(payment) })
	await until(
		() => h.token.publicNotes(),
		(rs) => rs.some((r) => r.label === code.label && r.balance === REQUEST_AMOUNT),
		"NOTES_NOT_SYNCED",
		"the paid request's note never showed in the wallet",
	)
	await waitApproved(c, code.label, "requestRoot", "request")
	await proveAndLand(c, h, "requestUnshield", await h.token.unshieldPublicNotes(REQUEST_AMOUNT, code.label))
}
