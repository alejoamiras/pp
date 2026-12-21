import { PoolClientError, spendRevertCode } from "@pp/pool-client"
import { type Account, type Chain, type Hash, hexToBigInt, isAddressEqual, isHash, type PublicClient, type WalletClient } from "viem"
import { PROCESSOR_PORTAL_ABI } from "../factory-abi"
import { sendGasLimit } from "../l1-gas"
import { type Intent, latestMined, observe, planAttempt } from "./attempts"
import { contractRevert, guarded, translate, walletRefusal } from "./boundary"
import { assertBridgeSpend, snapshotSpend } from "./checks"
import { BridgeClientError, type StaleRootCode } from "./errors"
import { Journal, type JournalRecord, type KeyValueStore } from "./journal"
import type { Preflights } from "./preflight"
import {
	type BridgeIntent,
	type Resolution,
	type ResolverClient,
	type ResolverDeployment,
	resolveNullifier,
	revertCause,
	revertData,
} from "./resolve"
import { type BridgeSession, type SessionSecrets, useSession } from "./session"
import type { BridgeReceipt, PreparedBridgeSpend } from "./types"

export type SubmitReader = ResolverClient & Pick<PublicClient, "simulateContract" | "estimateContractGas" | "waitForTransactionReceipt">

export type SubmitContext = {
	deployment: ResolverDeployment & { id: string }
	reader: SubmitReader
	store: KeyValueStore
	preflights: Preflights
	/** Refuses with `SPONSOR_SHORT` when the SponsoredFPC no longer holds a sponsored send's fee floor. */
	sponsorCovers: () => Promise<void>
	/** Proves the same note, amount and recipient again after a fresh sync (`prepareBridgeSpend`). */
	reprove: (s: BridgeSession, spend: PreparedBridgeSpend) => Promise<PreparedBridgeSpend>
	receiptTimeoutMs: number
}

export type SubmitOptions = { onReprove?: (code: StaleRootCode) => void; acceptUncertain?: boolean }

/** A third stale result is reported, not re-proved: roots that keep moving need the user. */
export const MAX_REPROOFS = 2

export type Run = {
	ctx: SubmitContext
	l1: WalletClient
	account: Account
	chain: Chain | null
	session: BridgeSession
	secrets: SessionSecrets
	journal: Journal
	o: SubmitOptions
}

type SendPlan = { record: JournalRecord; previous: string | null }

/** A spend cleared to go out, and the record its send writes first. */
export type Planned = { spend: PreparedBridgeSpend; plan: SendPlan }

/** Why one call of a transaction that reverted mined failed, as far as a replay shows. */
export type Cause = { stale: StaleRootCode | null; revert?: string }

/**
 * One wallet call over checked spends: `send` hands it to the wallet; `causes` replays a mined
 * revert and names each call's cause, in plan order.
 */
export type Outbound = { send: () => Promise<Hash>; causes: (hash: Hash, block: bigint) => Promise<readonly Cause[]> }

/** One planned spend once its send may be out: the verified receipt, or the error naming its state. */
export type Settled = { receipt: BridgeReceipt } | { error: BridgeClientError }

const STALE_CODES: ReadonlySet<string> = new Set<StaleRootCode>(["STATE_ROOT_STALE", "KEYSTORE_ROOT_STALE", "ASP_ROOT_STALE"])

const staleCode = (e: unknown): StaleRootCode | null =>
	e instanceof PoolClientError && STALE_CODES.has(e.code) ? (e.code as StaleRootCode) : null

export const contextOf = async <C extends SubmitContext>(ctx: C | (() => Promise<C>)): Promise<C> =>
	typeof ctx === "function" ? (ctx as () => Promise<C>)() : ctx

// The proof's own nullifier, never the metadata field: checks have tied the two together by now.
export const intentOf = (s: PreparedBridgeSpend): Intent => ({
	nullifier: s.proof.pubSignals[0]?.[0] as bigint,
	recipient: s.recipient.toString(),
	amount: s.amount,
})

/** A re-proof refreshes roots only: the same note, amount, recipient and claim, or nothing is sent. */
export function sameSpend(was: PreparedBridgeSpend, now: PreparedBridgeSpend): PreparedBridgeSpend {
	const a = intentOf(was)
	const b = intentOf(now)
	const same =
		a.nullifier === b.nullifier &&
		a.amount === b.amount &&
		a.recipient === b.recipient &&
		was.spentCommitment === now.spentCommitment &&
		was.claimSalt === now.claimSalt &&
		was.secretHash.toLowerCase() === now.secretHash.toLowerCase()
	if (!same) throw new BridgeClientError("SPEND_MISMATCH", { check: "request" })
	return now
}

const bridgeIntentOf = (s: PreparedBridgeSpend): BridgeIntent => ({
	nullifier: s.proof.pubSignals[0]?.[0] as bigint,
	amount: s.amount,
	secretHash: hexToBigInt(s.secretHash),
})

/**
 * A receipt for a verified event, a throw for another spend or for a success whose event the RPC did
 * not show, `null` while nothing landed. Each throw names the spend's `nullifier`; `hash` is the user's
 * own successful transaction, when there is one.
 */
export function outcome(r: Resolution, nullifier: bigint, hash?: Hash): BridgeReceipt | null {
	const detail = hash ? { nullifier, l1TxHash: hash } : { nullifier }
	if (r.kind === "bridged") return r.receipt
	if (r.kind === "elsewhere") throw new BridgeClientError("CONSUMED_ELSEWHERE", detail)
	// The resolver answers `inconsistent` only after the user's own success, whose hash every such caller passes.
	if (r.kind === "inconsistent") throw new BridgeClientError("MINED_UNREAD", detail)
	return null
}

export const resolveFor = (run: Run, s: PreparedBridgeSpend, ownSucceeded: boolean, minHead?: bigint) =>
	resolveNullifier(run.ctx.reader, run.ctx.deployment, bridgeIntentOf(s), ownSucceeded, minHead)

const bridgeCall = (run: Run, s: PreparedBridgeSpend) => ({
	address: run.ctx.deployment.portal,
	abi: PROCESSOR_PORTAL_ABI,
	functionName: "bridgeFromPool" as const,
	args: [s.proof, s.noteData, s.secretHash] as const,
	account: run.account,
})

export async function openRun(
	ctx: SubmitContext,
	l1: WalletClient,
	account: Account | undefined,
	chain: Chain | undefined,
	s: unknown,
	o: SubmitOptions,
	snap: PreparedBridgeSpend,
): Promise<Run> {
	const { session, secrets } = useSession(s, ctx.deployment.id)
	if (!account) throw new BridgeClientError("RPC_FAILED", { source: "AccountNotFoundError" })
	if ((await l1.getChainId()) !== ctx.deployment.chainId || (chain && chain.id !== ctx.deployment.chainId))
		throw new BridgeClientError("CHAIN_MISMATCH")
	if (isAddressEqual(account.address, session.l1Address)) throw new BridgeClientError("SENDER_IS_OWNER")
	ctx.preflights.require(ctx.deployment.id, snap.recipient)
	const journal = new Journal(ctx.store, secrets.journal, ctx.deployment.id)
	return { ctx, l1, account, chain: chain ?? null, session, secrets, journal, o }
}

/**
 * Whether a send may go out, judged over every earlier attempt: a verified event returns its receipt;
 * otherwise `planAttempt` decides. A record that no longer opens counts as an attempt that may land.
 */
export async function journalGuard(run: Run, s: PreparedBridgeSpend): Promise<{ receipt: BridgeReceipt } | SendPlan> {
	const intent = intentOf(s)
	const accept = run.o.acceptUncertain === true
	const { raw, record } = await run.journal.read(intent.nullifier)
	if (raw === null) return { record: { ...intent, attempts: [{}] }, previous: null }
	const held: JournalRecord = record ?? { ...intent, attempts: [], evicted: true }
	const observed = await Promise.all(held.attempts.map((a) => observe(run.ctx.reader, a)))
	const mined = latestMined(observed)
	const resolution = await resolveFor(run, s, mined !== undefined, mined?.block).catch((e: unknown) => {
		if (mined) throw new BridgeClientError("UNCERTAIN", { nullifier: intent.nullifier, l1TxHash: mined.hash })
		throw e
	})
	const receipt = outcome(resolution, intent.nullifier, mined?.hash)
	if (receipt) return { receipt }
	const plan = planAttempt(
		held,
		observed.map((x) => x.state),
		intent,
		accept,
	)
	if (plan.kind === "refuse") {
		const last = plan.hashes.at(-1)
		throw new BridgeClientError(plan.code, last ? { nullifier: intent.nullifier, l1TxHash: last } : { nullifier: intent.nullifier })
	}
	return { record: plan.record, previous: raw }
}

/** The pool's own root check: a stale root's code, `null` when fresh; any other failure throws. */
export async function staleRoot(run: Run, s: PreparedBridgeSpend): Promise<StaleRootCode | null> {
	try {
		await run.session.pool.assertFresh(s)
		return null
	} catch (e) {
		const stale = staleCode(e)
		if (stale) return stale
		throw e
	}
}

type Fresh = { kind: "ready"; gas: bigint } | { kind: "stale"; stale: StaleRootCode } | { kind: "done"; receipt: BridgeReceipt }

/** The pool's root check, then the real call simulated from the sender; any other revert goes to the resolver. */
export async function freshness(run: Run, s: PreparedBridgeSpend): Promise<Fresh> {
	const root = await staleRoot(run, s)
	if (root) return { kind: "stale", stale: root }
	const call = bridgeCall(run, s)
	try {
		await run.ctx.reader.simulateContract(call)
		return { kind: "ready", gas: sendGasLimit(await run.ctx.reader.estimateContractGas(call)) }
	} catch (e) {
		const data = revertData(e)
		const stale = data ? spendRevertCode(data) : null
		if (stale) return { kind: "stale", stale }
		const reverted = contractRevert(e)
		if (data === undefined && !reverted) throw e
		const receipt = outcome(await resolveFor(run, s, false), intentOf(s).nullifier)
		if (receipt) return { kind: "done", receipt }
		throw new BridgeClientError("SIMULATION_REVERTED", reverted ?? {})
	}
}

/**
 * The transaction may be out, so this never reports `RPC_FAILED`: a found event wins, anything else is
 * `UNCERTAIN`. `minHead` is a mined receipt's block, so a lagging head cannot hide its event; a log
 * backend that has not reached it gets a second scan to the head it reports, which can still find an
 * earlier copy's event.
 */
async function afterSendFailure(run: Run, s: PreparedBridgeSpend, hash?: Hash, minHead?: bigint): Promise<BridgeReceipt> {
	const scan = (floor?: bigint) => resolveFor(run, s, false, floor).catch(() => null)
	let r = await scan(minHead)
	if (r?.kind !== "bridged" && minHead !== undefined) r = await scan()
	if (r?.kind === "bridged") return r.receipt
	throw new BridgeClientError("UNCERTAIN", hash ? { l1TxHash: hash } : {})
}

function withHash(r: JournalRecord, hash: Hash): JournalRecord {
	return { ...r, attempts: [...r.attempts.slice(0, -1), { l1TxHash: hash }] }
}

/** The portal call `submit` sends for one spend; a mined revert's cause comes from replaying that transaction. */
export function direct(run: Run, s: PreparedBridgeSpend, gas: bigint): Outbound {
	return {
		send: () => run.l1.writeContract({ ...bridgeCall(run, s), chain: run.chain, gas }),
		causes: async (hash) => [{ stale: await revertCause(run.ctx.reader, hash, spendRevertCode).catch(() => null) }],
	}
}

const settleEach = <T>(xs: readonly T[], f: (x: T, i: number) => Promise<BridgeReceipt>): Promise<Settled[]> =>
	Promise.all(
		xs.map((x, i) =>
			f(x, i).then(
				(receipt) => ({ receipt }),
				(e: unknown) => ({ error: translate(e) }),
			),
		),
	)

/** Each restore on its own, so one that fails leaves only its record unconfirmed; then the first failure. */
async function restoreAll(run: Run, planned: readonly Planned[], written: readonly string[]): Promise<void> {
	const restores = await Promise.allSettled(
		planned.map((p, i) => run.journal.restore(p.plan.record.nullifier, p.plan.previous, written[i] as string)),
	)
	const failed = restores.find((r) => r.status === "rejected")
	if (failed) throw failed.reason
}

/** Every record's hashless attempt, in order; a failed write restores the ones before it, then throws. */
async function writeAttempts(run: Run, planned: readonly Planned[]): Promise<string[]> {
	const written: string[] = []
	for (const p of planned) {
		try {
			written.push(await run.journal.write(p.plan.record))
		} catch (e) {
			await restoreAll(run, planned.slice(0, written.length), written)
			throw e
		}
	}
	return written
}

/**
 * Every spend from the receipt. A record whose hash was not saved still holds a hashless attempt, so
 * only a found event places it; otherwise it is `UNCERTAIN`, or `MINED_UNREAD` after our own success. A
 * single send whose hash was not saved answers at once; a batch always waits, so the records that hold
 * the hash are placed from the receipt.
 */
async function placeAll(run: Run, planned: readonly Planned[], out: Outbound, hash: Hash, saved: readonly boolean[]): Promise<Settled[]> {
	const wait = planned.length > 1 || saved[0] === true
	const receipt = wait
		? await run.ctx.reader.waitForTransactionReceipt({ hash, timeout: run.ctx.receiptTimeoutMs }).catch(() => null)
		: null
	if (!receipt) return settleEach(planned, (p) => afterSendFailure(run, p.spend, hash))
	// viem answers with a replacement's receipt when the wallet sped up or cancelled the send, and
	// only our own transaction's success implies a bridge event.
	const own = receipt.transactionHash === hash
	const succeeded = own && receipt.status === "success"
	let causes: Promise<readonly Cause[]> | undefined
	const causeOf = async (i: number): Promise<Cause> => {
		causes ??= out.causes(hash, receipt.blockNumber).catch(() => [])
		return (await causes)[i] ?? { stale: null }
	}
	// Our own transaction succeeded, and it is atomic: every spend in it went through, so a spend no
	// event places is MINED_UNREAD with its hash, never UNCERTAIN, whatever its record holds.
	const unplaced = (s: PreparedBridgeSpend) =>
		afterSendFailure(run, s, hash, receipt.blockNumber).catch((e: unknown) => {
			if (succeeded && e instanceof BridgeClientError && e.code === "UNCERTAIN")
				throw new BridgeClientError("MINED_UNREAD", { l1TxHash: hash })
			throw e
		})
	return settleEach(planned, async (p, i) => {
		if (!saved[i]) return unplaced(p.spend)
		// From here a transaction is mined, so a failed read carries its hash, never RPC_FAILED.
		const resolved = await resolveFor(run, p.spend, succeeded, receipt.blockNumber).catch(() => null)
		if (!resolved) return unplaced(p.spend)
		const done = outcome(resolved, intentOf(p.spend).nullifier, hash)
		if (done) return done
		if (!own) return afterSendFailure(run, p.spend, hash, receipt.blockNumber)
		throw new BridgeClientError("REVERTED", { ...(await causeOf(i)), l1TxHash: hash })
	})
}

/**
 * Writes every planned record, hands `out` to the wallet once, writes its hash into every record and
 * places each spend from the receipt. Throws only while nothing can be out: a sponsor short of the floor
 * (`SPONSOR_SHORT`) or a failed sponsor read, both before anything is written, another chain, a preflight
 * that no longer holds, a failed write or the user's refusal, after which every record written is restored.
 */
export async function broadcast(run: Run, planned: readonly Planned[], out: Outbound): Promise<Settled[]> {
	// The preflight's sponsor read can be ten minutes old; a deposit whose claim no one would pay waits here
	// instead. First, so no node read sits between the wallet checks below and the send.
	await run.ctx.sponsorCovers()
	// Read again through the client that signs: proving and simulation leave time for the wallet to
	// move. Before the preflight is consumed, so a mismatch spends nothing and writes nothing; the
	// preflight's Aztec reads stay the last ones before the send. viem's own check at the send stays,
	// but past the handoff its error may follow a broadcast.
	if ((await run.l1.getChainId()) !== run.ctx.deployment.chainId) throw new BridgeClientError("CHAIN_MISMATCH")
	await run.ctx.preflights.consume(run.ctx.deployment.id, (planned[0] as Planned).spend.recipient)
	const written = await writeAttempts(run, planned)
	let hash: unknown
	try {
		hash = await out.send()
	} catch (e) {
		const refused = walletRefusal(e)
		if (!refused) return settleEach(planned, (p) => afterSendFailure(run, p.spend))
		await restoreAll(run, planned, written)
		throw refused
	}
	// A wallet can answer a broadcast with something that is no hash; each record then keeps its
	// hashless attempt, which only a found event places.
	if (typeof hash !== "string" || !isHash(hash)) return settleEach(planned, (p) => afterSendFailure(run, p.spend))
	const saved = await Promise.allSettled(planned.map((p) => run.journal.write(withHash(p.plan.record, hash))))
	return placeAll(
		run,
		planned,
		out,
		hash,
		saved.map((w) => w.status === "fulfilled"),
	)
}

function onlyReceipt(settled: readonly Settled[]): BridgeReceipt {
	const one = settled[0] as Settled
	if ("receipt" in one) return one.receipt
	throw one.error
}

/**
 * Sends a checked bridge spend and returns the receipt of the verified `BridgedFromPool` event for
 * its nullifier, whichever transaction carried it. Never resubmits by itself: a send whose outcome
 * is unknown ends `UNCERTAIN` and needs `acceptUncertain` to try again. Before anything is written, the
 * SponsoredFPC must still hold a sponsored send's fee floor (`SPONSOR_SHORT`; a failed node read is
 * `RPC_FAILED`), and the wallet's chain is read again: another chain is `CHAIN_MISMATCH`, and a failed
 * read is `RPC_FAILED` with its source. The user's refusal restores the journal and is `RPC_FAILED`
 * (`UserRejectedRequestError`); `walletRefusal` states what a refusal is taken to prove. A second call
 * for the same nullifier while one runs in this process is `IN_FLIGHT`, whatever deployment, vault or
 * store it names.
 *
 * Known limit: the journal is authenticated, not fresh, and kept per deployment. A record deleted or
 * rolled back in the store, a second process or tab over the same storage, or a later send of the
 * note through another generation's portal on the same vault, can let a note be sent again while an
 * earlier send is pending; the vault lets only one land, so the cost is a reverted transaction's gas.
 *
 * @param ctx a function is called only after the spend is snapshotted and its note held, so a context
 *   that needs IO (the client's one-time deployment check) keeps both guarantees.
 */
export function submit(
	ctx: SubmitContext | (() => Promise<SubmitContext>),
	spend: PreparedBridgeSpend,
	l1: WalletClient,
	s: BridgeSession,
	o: SubmitOptions = {},
): Promise<BridgeReceipt> {
	return guarded(async () => {
		// Taken before the first await, so nothing the caller does afterwards changes what is checked or sent.
		let snap = snapshotSpend(spend)
		const release = holdNotes([snap])
		try {
			const { account, chain } = l1
			const run = await openRun(await contextOf(ctx), l1, account, chain, s, o, snap)
			for (let reproofs = 0; ; reproofs++) {
				await assertBridgeSpend(snap, run.session.pool, run.secrets.claimKey, run.ctx.deployment)
				const guard = await journalGuard(run, snap)
				if ("receipt" in guard) return guard.receipt
				const fresh = await freshness(run, snap)
				if (fresh.kind === "done") return fresh.receipt
				if (fresh.kind === "ready")
					return onlyReceipt(await broadcast(run, [{ spend: snap, plan: guard }], direct(run, snap, fresh.gas)))
				if (reproofs === MAX_REPROOFS) throw new BridgeClientError("STALE", { stale: fresh.stale })
				o.onReprove?.(fresh.stale)
				snap = sameSpend(snap, snapshotSpend(await run.ctx.reprove(run.session, snap)))
			}
		} finally {
			release()
		}
	})
}

/**
 * Invariant: within one runtime, at most one `submit` or `submitBatch` at a time reaches a wallet for
 * a given proof nullifier. The key is the nullifier alone, the one value the proof itself commits to,
 * so no caller-supplied deployment, vault or store can split it; equal nullifiers on two chains or
 * pools only queue behind each other. Separate processes or tabs are not covered: the journal has no
 * compare-and-set and is per deployment, so both may send, and the vault lets one land.
 */
const running = new Set<bigint>()

/**
 * Holds every spend's note, or none: one already held is `IN_FLIGHT`.
 * @throws BridgeClientError `SPEND_MISMATCH` (`nullifier`) when a proof's first signal is missing or is not its spend's nullifier
 */
export function holdNotes(spends: readonly PreparedBridgeSpend[]): () => void {
	const keys = spends.map((s) => {
		const key = s.proof.pubSignals[0]?.[0]
		if (key === undefined || key !== s.nullifier) throw new BridgeClientError("SPEND_MISMATCH", { check: "nullifier" })
		return key
	})
	if (keys.some((k) => running.has(k))) throw new BridgeClientError("IN_FLIGHT")
	for (const k of keys) running.add(k)
	return () => {
		for (const k of keys) running.delete(k)
	}
}
