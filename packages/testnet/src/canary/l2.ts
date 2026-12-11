/** The canary's L2 sends: each recorded before its broadcast, sent once, and required to land. */
import type { ExecutionPayload } from "@aztec-labs/stdlib/tx"
import { type Account, type Device, type ProvenTx, type SendOutcome, sendAndWait } from "@pp/bridge-core/account"
import type { LabelPath } from "@pp/label-paths"
import { logLine, report } from "../cli/common"
import { activePath, type CheckedSpend, checkedSpend } from "../checked-transfer"
import { CanaryError, type Wait } from "../report"
import type { TokenView } from "../token"
import { type CanaryContext, L2_WAIT_TIMEOUT_SEC } from "./context"
import { rereadUntil } from "./poll"
import type { BlockRef } from "../checked-transfer"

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

/** Proves `payload` from the holder, then sends it once and requires it to land. */
export async function proveAndLand(c: CanaryContext, h: Holder, step: string, payload: ExecutionPayload): Promise<SendOutcome> {
	const t0 = performance.now()
	const proven = await h.account.prove(payload)
	const out = await sendProven(c, step, proven, performance.now() - t0)
	landed(out, step)
	return out
}

function recordChecks(c: CanaryContext, step: string, k: Omit<CheckedSpend, "outcome">): void {
	const { facts, verdict, proven } = k
	c.report.push("checks", {
		step,
		txHash: proven.txHash.toString(),
		anchorBlock: proven.anchor.number,
		anchorTime: proven.anchor.timestamp,
		sequence: facts.record.sequence,
		l1Block: facts.l1.l1Block,
		l1BlockHash: facts.l1.l1BlockHash,
		poolRootParity: verdict.parity.poolRoot,
		rootTimeParity: verdict.parity.rootTime,
		windowLeftSec: verdict.windowLeft,
		failed: verdict.failed,
	})
	c.report.flush()
	report("checked", {
		step,
		anchorBlock: proven.anchor.number,
		sequence: facts.record.sequence,
		windowLeftSec: verdict.windowLeft,
		failed: verdict.failed.join(","),
	})
}

/**
 * A checked spend of the holder's `label` notes, built by `build` from the label's path, required to land.
 * `beforeSend` sees the proof once its checks passed, before its broadcast.
 */
export async function spendLabel(
	c: CanaryContext,
	h: Holder,
	step: string,
	at: { label: bigint; post: BlockRef },
	build: (path: LabelPath) => Promise<ExecutionPayload>,
	beforeSend?: (proven: ProvenTx) => void,
): Promise<SendOutcome & { status: "checkpointed" }> {
	let provingMs: number | undefined
	const r = await checkedSpend(
		c.spendIo,
		{ ...at, minSequence: c.minSequence },
		{
			prove: async (path) => h.account.prove(await build(path)),
			send: (proven) => {
				beforeSend?.(proven)
				return sendProven(c, step, proven, provingMs)
			},
			onChecked: (k) => {
				provingMs = k.provingMs
				recordChecks(c, step, k)
			},
		},
	)
	landed(r.outcome, step)
	return r.outcome
}

const APPROVAL_BUDGET_MS = 30 * 60_000
const APPROVAL_POLL_MS = 15_000

/**
 * Resolves once a record carries `label` as ACTIVE, the bot's intake having approved its birth; logged as
 * "waiting for <what> root" and timed as `wait`.
 * @throws CanaryError `BIRTH_ROOT_TIMEOUT` when no record carries it within 30 min; `READ_FAULT` after
 * more than `MAX_FAULTS` failed reads in a row; a read's verdict, such as a `SnapshotError`, as thrown
 */
export async function waitApproved(c: CanaryContext, label: bigint, wait: Wait, what: string): Promise<void> {
	c.log(`waiting for the ${what} root`)
	const t0 = performance.now()
	const end = Date.now() + APPROVAL_BUDGET_MS
	await rereadUntil({
		read: () => activePath(c.spendIo, label),
		done: (active) => active !== undefined,
		over: () => Date.now() >= end,
		pauseMs: APPROVAL_POLL_MS,
		errorClass: "BIRTH_ROOT_TIMEOUT",
		what: `no record carried the ${what} within 30 min`,
		log: c.log,
	})
	c.report.wait(wait, performance.now() - t0)
}

/**
 * Re-reads `read` until `done` holds, `pauseMs` apart, for `reads` reads: the wallet's note sync trails the
 * block that made them. A failed read counts toward them, but only an answered one ends the wait.
 * @throws CanaryError `errorClass` when it never holds; `READ_FAULT` after more than `MAX_FAULTS` failed
 * reads in a row
 */
export async function until<T>(
	read: () => Promise<T>,
	done: (v: T) => boolean,
	errorClass: string,
	what: string,
	reads = 30,
	pauseMs = 4_000,
): Promise<T> {
	return rereadUntil({ read, done, over: (n) => n >= reads, pauseMs, errorClass, what, log: logLine })
}
