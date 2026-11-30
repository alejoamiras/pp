import type { Address, Hash, Hex, PublicClient, WalletClient } from "viem"
import { PROCESSOR_PORTAL_ABI } from "../factory-abi"
import { sendGasLimit } from "../l1-gas"
import { contractRevert, decodeReturnError, guarded } from "./boundary"
import { assertBridgeSpend, snapshotSpend } from "./checks"
import { BridgeClientError, type BridgeClientErrorCode, type StaleRootCode } from "./errors"
import { batchCall } from "./multicall"
import { revertData } from "./resolve"
import { MAX_BATCH } from "./select"
import type { BridgeSession } from "./session"
import {
	broadcast,
	contextOf,
	direct,
	freshness,
	holdNotes,
	journalGuard,
	MAX_REPROOFS,
	type Outbound,
	openRun,
	outcome,
	type Planned,
	type Run,
	resolveFor,
	type Settled,
	type SubmitContext,
	type SubmitOptions,
	sameSpend,
	staleRoot,
} from "./submit"
import type { BridgeReceipt, PreparedBridgeSpend } from "./types"

/**
 * One spend's outcome in a batch. `open`: the batch reverted and the note is unspent, so a plain send
 * may go again. `uncertain`: a send may still land or the chain cannot place it, so a plain `submit`
 * refuses until `acceptUncertain`. `consumed`: another bridge or pool transaction spent the note.
 */
export type BatchItem = { nullifier: bigint } & (
	| { outcome: "bridged"; receipt: BridgeReceipt }
	| {
			outcome: "open" | "uncertain" | "consumed"
			code: BridgeClientErrorCode
			l1TxHash?: Hash
			stale?: StaleRootCode | null
			revert?: string
	  }
)

/** A batch never overrides an uncertain record: that retry goes one note at a time, through `submit`. */
export type BatchOptions = Pick<SubmitOptions, "onReprove">

export type BatchContext = SubmitContext & { deployment: SubmitContext["deployment"] & { maxBatch: number } }

/** What the portal still accepts before its lifetime cap, read live: `LIFETIME_CAP - grossAccepted`, 0 at or past it. */
export async function portalCapacity(reader: Pick<PublicClient, "readContract">, portal: Address): Promise<bigint> {
	const at = { address: portal, abi: PROCESSOR_PORTAL_ABI } as const
	const [cap, gross] = await Promise.all([
		reader.readContract({ ...at, functionName: "LIFETIME_CAP" }),
		reader.readContract({ ...at, functionName: "grossAccepted" }),
	])
	return cap > gross ? cap - gross : 0n
}

const request = () => new BridgeClientError("SPEND_MISMATCH", { check: "request" })

/** Snapshots of 2..`MAX_BATCH` spends of distinct notes to one recipient, the list read once by index. */
function snapshotBatch(spends: readonly PreparedBridgeSpend[]): PreparedBridgeSpend[] {
	if (!Array.isArray(spends)) throw new BridgeClientError("SPEND_MISMATCH", { check: "shape" })
	const n = spends.length
	if (n < 2 || n > MAX_BATCH) throw request()
	const snaps: PreparedBridgeSpend[] = []
	for (let i = 0; i < n; i++) snaps.push(snapshotSpend(spends[i]))
	const to = (s: PreparedBridgeSpend) => s.recipient.toString().toLowerCase()
	if (new Set(snaps.map((s) => s.nullifier)).size !== n || snaps.some((s) => to(s) !== to(snaps[0] as PreparedBridgeSpend)))
		throw request()
	return snaps
}

type Ready = { kind: "ready"; planned: Planned[]; out: Outbound }

/**
 * A pass that needs another: the spends still to send and the stale ones among them; `cost` is what
 * is reported once rounds run out, `null` when the pass only saw spends leave as bridged.
 */
type Again = { kind: "again"; live: PreparedBridgeSpend[]; stale: ReadonlyMap<bigint, StaleRootCode>; cost: BridgeClientError | null }

const again = (live: PreparedBridgeSpend[], stale: ReadonlyMap<bigint, StaleRootCode>, cost: BridgeClientError | null): Again => ({
	kind: "again",
	live,
	stale,
	cost,
})

const staleCost = (live: readonly PreparedBridgeSpend[], stale: ReadonlyMap<bigint, StaleRootCode>) => {
	const first = live.map((s) => stale.get(s.nullifier)).find((c) => c !== undefined)
	return first ? new BridgeClientError("STALE", { stale: first }) : null
}

/** `submit`'s checks and journal guard for each live spend: one already bridged leaves, and any refusal throws. */
async function checkAll(run: Run, live: readonly PreparedBridgeSpend[], bridged: Map<bigint, BridgeReceipt>): Promise<Planned[]> {
	const planned: Planned[] = []
	for (const spend of live) {
		await assertBridgeSpend(spend, run.session.pool, run.secrets.claimKey, run.ctx.deployment)
		const guard = await journalGuard(run, spend)
		if ("receipt" in guard) bridged.set(spend.nullifier, guard.receipt)
		else planned.push({ spend, plan: guard })
	}
	return planned
}

/** One spend left goes as `submit` sends it, with its simulation and diagnostics. */
async function freshenOne(run: Run, p: Planned, bridged: Map<bigint, BridgeReceipt>): Promise<Ready | Again> {
	const fresh = await freshness(run, p.spend)
	if (fresh.kind === "ready") return { kind: "ready", planned: [p], out: direct(run, p.spend, fresh.gas) }
	if (fresh.kind === "stale")
		return again([p.spend], new Map([[p.spend.nullifier, fresh.stale]]), new BridgeClientError("STALE", { stale: fresh.stale }))
	bridged.set(p.spend.nullifier, fresh.receipt)
	return again([], new Map(), null)
}

/** A failed call's stale root, or the refusal its revert names. */
function staleOrRefuse(data: Hex | undefined): StaleRootCode {
	const cause = decodeReturnError(data ?? "0x")
	if (cause.stale) return cause.stale
	throw new BridgeClientError("SIMULATION_REVERTED", cause.revert ? { revert: cause.revert } : {})
}

/**
 * The whole call simulated from the sender with `allowFailure: true`, since `aggregate3` hides an
 * inner revert behind its own. A failed call resolves by its own intent first, so a copy that landed
 * leaves as bridged; then a stale root is kept for re-proving and any other revert refuses the batch.
 */
async function simulateBatch(
	run: Run,
	spends: readonly PreparedBridgeSpend[],
	bridged: Map<bigint, BridgeReceipt>,
	stale: Map<bigint, StaleRootCode>,
) {
	const { result } = await run.ctx.reader.simulateContract({
		...batchCall(run.ctx.deployment.portal, spends, true),
		account: run.account,
	})
	for (const [i, spend] of spends.entries()) {
		const call = result[i]
		if (call?.success) continue
		const receipt = outcome(await resolveFor(run, spend, false))
		if (receipt) {
			bridged.set(spend.nullifier, receipt)
			stale.delete(spend.nullifier)
		} else stale.set(spend.nullifier, staleOrRefuse(call?.returnData))
	}
}

/**
 * The gas of the call that is sent (`allowFailure: false`). A revert here means a call stopped passing
 * after the simulation, as when a copy landed in between: each call resolves by its own intent and
 * the rest are checked again, in a round of their own.
 */
async function estimateBatch(run: Run, planned: Planned[], bridged: Map<bigint, BridgeReceipt>): Promise<Ready | Again> {
	const spends = planned.map((p) => p.spend)
	const call = { ...batchCall(run.ctx.deployment.portal, spends, false), account: run.account, value: 0n }
	try {
		return { kind: "ready", planned, out: batchOut(run, spends, sendGasLimit(await run.ctx.reader.estimateContractGas(call))) }
	} catch (e) {
		const reverted = contractRevert(e)
		if (revertData(e) === undefined && !reverted) throw e
		for (const spend of spends) {
			const receipt = outcome(await resolveFor(run, spend, false))
			if (receipt) bridged.set(spend.nullifier, receipt)
		}
		const live = spends.filter((s) => !bridged.has(s.nullifier))
		return again(live, new Map(), new BridgeClientError("SIMULATION_REVERTED", reverted ?? {}))
	}
}

/** The pool's root check for each spend, then the batch simulated; a pass that changed nothing goes to the estimate. */
async function freshenBatch(run: Run, planned: Planned[], bridged: Map<bigint, BridgeReceipt>): Promise<Ready | Again> {
	const stale = new Map<bigint, StaleRootCode>()
	for (const { spend } of planned) {
		const root = await staleRoot(run, spend)
		if (root) stale.set(spend.nullifier, root)
	}
	await simulateBatch(
		run,
		planned.map((p) => p.spend),
		bridged,
		stale,
	)
	const live = planned.filter((p) => !bridged.has(p.spend.nullifier))
	const spends = live.map((p) => p.spend)
	if (stale.size > 0 || live.length < planned.length) return again(spends, stale, staleCost(spends, stale))
	return estimateBatch(run, live, bridged)
}

/** The batch as the wallet sends it, with no value; a mined revert is replayed with `allowFailure: true` to name each call's cause. */
function batchOut(run: Run, spends: readonly PreparedBridgeSpend[], gas: bigint): Outbound {
	const { portal } = run.ctx.deployment
	return {
		send: () => run.l1.writeContract({ ...batchCall(portal, spends, false), account: run.account, chain: run.chain, gas, value: 0n }),
		causes: async (_hash, block) => {
			// Best effort: the parent block lacks whatever was mined before the batch in its own block.
			const at = { ...batchCall(portal, spends, true), account: run.account, gas, blockNumber: block - 1n }
			const { result } = await run.ctx.reader.simulateContract(at)
			return result.map((r) => (r.success ? { stale: null } : decodeReturnError(r.returnData)))
		},
	}
}

/** Re-proves each stale live spend for the same note, amount and recipient, one at a time. */
async function reprove(run: Run, pass: Again): Promise<PreparedBridgeSpend[]> {
	const live: PreparedBridgeSpend[] = []
	for (const spend of pass.live) {
		const code = pass.stale.get(spend.nullifier)
		if (code) run.o.onReprove?.(code)
		live.push(code ? sameSpend(spend, snapshotSpend(await run.ctx.reprove(run.session, spend))) : spend)
	}
	return live
}

/** Refuses a send whose total exceeds what the portal still accepts, read live, then broadcasts it. */
async function dispatch(run: Run, ready: Ready): Promise<Map<bigint, Settled>> {
	const total = ready.planned.reduce((t, p) => t + p.spend.amount, 0n)
	if (total > (await portalCapacity(run.ctx.reader, run.ctx.deployment.portal)))
		throw new BridgeClientError("SIMULATION_REVERTED", { revert: "CapExceeded" })
	const settled = await broadcast(run, ready.planned, ready.out)
	return new Map(ready.planned.map((p, i) => [p.spend.nullifier, settled[i] as Settled]))
}

const UNSENT: Partial<Record<BridgeClientErrorCode, "open" | "consumed">> = { REVERTED: "open", CONSUMED_ELSEWHERE: "consumed" }

function itemOf(nullifier: bigint, s: Settled): BatchItem {
	if ("receipt" in s) return { nullifier, outcome: "bridged", receipt: s.receipt }
	const { code, l1TxHash, stale, revert } = s.error
	return {
		nullifier,
		outcome: UNSENT[code] ?? "uncertain",
		code,
		...(l1TxHash ? { l1TxHash } : {}),
		...(stale !== undefined ? { stale } : {}),
		...(revert ? { revert } : {}),
	}
}

const itemsOf = (
	snaps: readonly PreparedBridgeSpend[],
	bridged: ReadonlyMap<bigint, BridgeReceipt>,
	settled: ReadonlyMap<bigint, Settled>,
) =>
	snaps.map(({ nullifier }): BatchItem => {
		const receipt = bridged.get(nullifier)
		return receipt ? { nullifier, outcome: "bridged", receipt } : itemOf(nullifier, settled.get(nullifier) as Settled)
	})

/**
 * Checks, then freshens, the live spends until one call can go: a round re-proves every stale spend
 * at once or checks again after the estimate reverted, at most `MAX_REPROOFS` of them; a pass in
 * which spends only left as bridged costs none, since each one shrinks the call.
 */
async function sendLive(run: Run, snaps: readonly PreparedBridgeSpend[]): Promise<BatchItem[]> {
	const bridged = new Map<bigint, BridgeReceipt>()
	let live: readonly PreparedBridgeSpend[] = snaps
	let rounds = 0
	for (;;) {
		const planned = await checkAll(run, live, bridged)
		if (planned.length === 0) return itemsOf(snaps, bridged, new Map())
		const pass =
			planned.length === 1 ? await freshenOne(run, planned[0] as Planned, bridged) : await freshenBatch(run, planned, bridged)
		if (pass.kind === "ready") return itemsOf(snaps, bridged, await dispatch(run, pass))
		if (pass.cost) {
			if (rounds === MAX_REPROOFS) throw pass.cost
			rounds++
		}
		live = await reprove(run, pass)
	}
}

/**
 * Sends 2..`MAX_BATCH` checked spends of distinct notes to one recipient in one Multicall3
 * `aggregate3` transaction (`allowFailure: false`, so it lands whole or not at all), and returns
 * each spend's outcome in the order given. Each spend is snapshotted, held, checked and journaled as
 * `submit` does it; a spend already bridged leaves the call, one left over goes as `submit`'s direct
 * portal call, and none left sends nothing.
 *
 * Nothing is sent when it throws: `SPEND_MISMATCH` (`request`) for a count outside 2..`MAX_BATCH`, a
 * repeated note or a second recipient; `IN_FLIGHT` when any of the notes is held, holding none of
 * them; `STAGE_UNSUPPORTED` (`NoMulticall3`) for more spends than the deployment's `maxBatch`; any
 * failure `submit` reports before its send, a journal refusal before anything is written and the
 * user's refusal once every record written is restored; `STALE` after `MAX_REPROOFS` rounds, each
 * re-proving every stale spend; `SIMULATION_REVERTED` with `revert` `CapExceeded` when the amounts
 * sent exceed the portal's live capacity. Receipts found before such a throw are not returned;
 * `records` and `recover` find them. Once a transaction may be out, every spend
 * returns as a `BatchItem`: `bridged` with the verified receipt, whichever transaction carried it;
 * `open` (`REVERTED`, with its own call's cause from a best-effort replay at the parent block);
 * `consumed` (`CONSUMED_ELSEWHERE`); `uncertain` (`UNCERTAIN`, `RPC_INCONSISTENT`).
 *
 * @param ctx a function is called only after every spend is snapshotted and every note held
 */
export function submitBatch(
	ctx: BatchContext | (() => Promise<BatchContext>),
	spends: readonly PreparedBridgeSpend[],
	l1: WalletClient,
	s: BridgeSession,
	o: BatchOptions = {},
): Promise<readonly BatchItem[]> {
	return guarded(async () => {
		// Taken before the first await, so nothing the caller does afterwards changes what is checked or sent.
		const snaps = snapshotBatch(spends)
		const release = holdNotes(snaps)
		try {
			const { account, chain } = l1
			const c = await contextOf(ctx)
			const run = await openRun(
				c,
				l1,
				account,
				chain,
				s,
				o.onReprove ? { onReprove: o.onReprove } : {},
				snaps[0] as PreparedBridgeSpend,
			)
			if (snaps.length > c.deployment.maxBatch) throw new BridgeClientError("STAGE_UNSUPPORTED", { source: "NoMulticall3" })
			return await sendLive(run, snaps)
		} finally {
			release()
		}
	})
}
