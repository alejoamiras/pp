/** The canary's L2 sends: each recorded before its broadcast, sent once, and required to land. */
import { type Account, type Device, type ProvenTx, type SendOutcome, sendAndWait } from "@pp/bridge-core/account"
import { report } from "../cli/common"
import { CanaryError } from "../report"
import type { TokenView } from "../token"
import { type CanaryContext, L2_WAIT_TIMEOUT_SEC } from "./context"

/** The canary's fresh account, its device and its view of the token. */
export type Holder = { device: Device; account: Account; token: TokenView }

/**
 * Sends `proven` once. Its hash enters the report before the broadcast, its timings and outcome after.
 * @returns the outcome, whatever it is
 */
export async function sendProven(c: CanaryContext, step: string, proven: ProvenTx, provingMs?: number): Promise<SendOutcome> {
	const entry: Record<string, string | number | undefined> = {
		step,
		txHash: proven.txHash.toString(),
		provingMs: provingMs && Math.round(provingMs),
	}
	c.report.push("sends", entry)
	c.report.flush()
	const out = await sendAndWait(c.node, proven, { l2WaitTimeoutSec: L2_WAIT_TIMEOUT_SEC })
	entry.inclusionMs = out.proposedMs
	entry.checkpointMs = out.proposedMs === undefined ? undefined : out.ms - out.proposedMs
	entry.outcome = out.status === "unresolved" ? `unresolved-${out.reason}` : out.status
	c.report.flush()
	report("l2-sent", { step, txHash: entry.txHash as string, outcome: entry.outcome })
	return out
}

/**
 * @throws CanaryError naming `step` unless `out` is checkpointed and successful
 */
export function landed(out: SendOutcome, step: string): asserts out is SendOutcome & { status: "checkpointed" } {
	if (out.status === "checkpointed") return
	const errorClass = out.status === "reverted" ? "REVERTED" : `UNRESOLVED_${out.reason.toUpperCase()}`
	throw new CanaryError("FAILED", errorClass, `${step} in L2 tx ${out.txHash}`)
}
