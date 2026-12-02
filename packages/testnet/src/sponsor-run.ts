/**
 * A Fee Juice top-up as a resumable sequence: mint the shortfall, approve, journal a fresh claim secret
 * and the deployer's nonce, deposit at that nonce, then claim. A rerun reads the journal and the chain and
 * continues from the first step not done; it never deposits for a journal whose deposit is on chain, and
 * never sends anything once the claim landed.
 */
import type { Hash, Hex } from "viem"
import { GuardError } from "./guards"
import type { TopUpJournal } from "./sponsor"

/** The portal's event for one deposit: the L1→L2 message hash and its leaf index. */
export type DepositSeen = { txHash: Hash; key: Hex; index: bigint }

/** What the node says of the claim's message: not in the tree yet, claimable, or consumed. */
export type ClaimState = "missing" | "found" | "nullified"

export type ClaimSend = "checkpointed" | "reverted" | "unresolved"

/** The reads and sends of a top-up, injected so the order and the rerun rules hold without a chain. */
export type TopUpIo = {
	journal: { read(): TopUpJournal | undefined; write(j: TopUpJournal): void; archive(tag: string): string }
	/** The deployer's fee asset balance and its allowance to the portal. */
	feeBalance(): Promise<bigint>
	allowance(): Promise<bigint>
	/** One mint to the deployer, landed. */
	mint(): Promise<Hash>
	/** Approves the portal for exactly `amount`, landed. */
	approve(amount: bigint): Promise<Hash>
	/** A block, the deployer's count mined at it, and its pending count on every endpoint, read after it. */
	nonces(): Promise<{ block: bigint; mined: number; pending: number }>
	newSecret(): Promise<{ secret: Hex; secretHash: Hex }>
	/** The journal's deposit sent at its nonce and landed: its event, or `undefined` when it reverted. */
	deposit(j: TopUpJournal): Promise<{ txHash: Hash; seen?: DepositSeen }>
	/** The portal's event for the journal's recipient, amount and secret hash, from `fromBlock` to `toBlock`. */
	findDeposit(j: TopUpJournal, toBlock: bigint): Promise<DepositSeen | undefined>
	/** Absent in a deposit-only run. */
	l2?: {
		claimState(j: TopUpJournal): Promise<ClaimState>
		/** Waits until the message is claimable or consumed. */
		waitClaimable(j: TopUpJournal): Promise<Exclude<ClaimState, "missing">>
		/** The claim proven and not sent: its hash first, then one send and its outcome. */
		proveClaim(j: TopUpJournal): Promise<{ txHash: Hex; send(): Promise<ClaimSend> }>
	}
	report(event: string, fields: Record<string, string | number | bigint | boolean>): void
}

export type TopUpRequest = {
	/** The L2 recipient, as a 32-byte word. */
	to: Hex
	mints: number
	mintAmount: bigint
	/** Archive a finished journal and start another. */
	fresh: boolean
}

/** Whole mints that bring `balance` to at least `amount`. */
export const mintsFor = (amount: bigint, balance: bigint, mintAmount: bigint): number =>
	balance >= amount ? 0 : Number((amount - balance + mintAmount - 1n) / mintAmount)

/**
 * Runs or resumes the top-up.
 * @returns 0 once the claim landed or, without `io.l2`, once the deposit did
 * @throws GuardError `journal` or `funds` for a journal it cannot continue or a deployer it cannot send from;
 *   Error for a send that reverted or ended unresolved, with the journal left to resume from
 */
export async function topUp(io: TopUpIo, req: TopUpRequest): Promise<number> {
	const kept = openJournal(io, req)
	if (kept === "claimed") return 0
	const j = kept?.deposit ? kept : await depositStep(io, req, kept)
	if (!io.l2) {
		io.report("claim-pending", { to: j.to, amount: j.amount, key: j.deposit?.key ?? "" })
		return 0
	}
	await claimStep(io, io.l2, j)
	return 0
}

/** The journal to continue, `undefined` for a fresh top-up, or `claimed` when there is nothing left to do. */
function openJournal(io: TopUpIo, req: TopUpRequest): TopUpJournal | undefined | "claimed" {
	const j = io.journal.read()
	if (!j) return undefined
	if (j.claim?.landed) {
		if (req.fresh) {
			io.report("journal-archived", { path: io.journal.archive("claimed") })
			return undefined
		}
		io.report("already-claimed", { to: j.to, amount: j.amount, claimTx: j.claim.txHash })
		return "claimed"
	}
	if (req.fresh) throw new GuardError("journal", "the journal's top-up has not claimed yet; run without --new to finish it")
	const amount = (BigInt(req.mints) * req.mintAmount).toString()
	if (BigInt(j.to) !== BigInt(req.to) || j.amount !== amount)
		throw new GuardError("journal", `the journal's top-up is ${j.amount} to ${j.to}; finish it with those before another`)
	return j
}

/** Deposits for a fresh top-up, or for a journal whose deposit is not on chain, and records its event. */
async function depositStep(io: TopUpIo, req: TopUpRequest, prepared: TopUpJournal | undefined): Promise<TopUpJournal> {
	const amount = BigInt(req.mints) * req.mintAmount
	const n = await io.nonces()
	if (prepared) {
		const seen = await io.findDeposit(prepared, n.block)
		if (seen) return record(io, prepared, seen)
		if (n.mined > prepared.depositNonce) {
			const to = io.journal.archive("void")
			throw new GuardError(
				"journal",
				`nonce ${prepared.depositNonce} was used by block ${n.block} and no deposit for this secret is on chain: nothing moved; ${to} holds the void journal, and a rerun starts afresh`,
			)
		}
	}
	if (n.pending !== n.mined)
		throw new GuardError("funds", `the deployer has ${n.pending - n.mined} transaction(s) waiting; rerun once they land`)
	if (prepared && n.mined !== prepared.depositNonce)
		throw new GuardError("journal", `the deployer's count is ${n.mined}, below the journal's deposit nonce ${prepared.depositNonce}`)
	const j = prepared ?? (await prepare(io, req, amount))
	await assertCanDeposit(io, amount)
	const sent = await io.deposit(j)
	if (!sent.seen) {
		const to = io.journal.archive("reverted")
		throw new Error(`the deposit ${sent.txHash} reverted: nothing moved; ${to} holds its journal, and a rerun starts afresh`)
	}
	return record(io, j, sent.seen)
}

/** Mints the shortfall and approves the amount, then journals the secret and the nonce the deposit will take. */
async function prepare(io: TopUpIo, req: TopUpRequest, amount: bigint): Promise<TopUpJournal> {
	const mints = mintsFor(amount, await io.feeBalance(), req.mintAmount)
	for (let i = 0; i < mints; i++) io.report("minted", { mint: i + 1, of: mints, txHash: await io.mint() })
	if ((await io.allowance()) < amount) io.report("approved", { amount, txHash: await io.approve(amount) })
	const n = await io.nonces()
	if (n.pending !== n.mined)
		throw new GuardError("funds", `the deployer has ${n.pending - n.mined} transaction(s) waiting; rerun once they land`)
	const { secret, secretHash } = await io.newSecret()
	const j: TopUpJournal = {
		to: req.to,
		amount: amount.toString(),
		secret,
		secretHash,
		depositNonce: n.mined,
		fromBlock: n.block.toString(),
	}
	io.journal.write(j)
	return j
}

/** @throws GuardError `funds` unless the deployer holds and has approved `amount` */
async function assertCanDeposit(io: TopUpIo, amount: bigint): Promise<void> {
	const [balance, allowance] = await Promise.all([io.feeBalance(), io.allowance()])
	if (balance < amount || allowance < amount)
		throw new GuardError(
			"funds",
			`the deposit needs ${amount} held and approved; the deployer holds ${balance} and approved ${allowance}`,
		)
}

function record(io: TopUpIo, j: TopUpJournal, seen: DepositSeen): TopUpJournal {
	const next = { ...j, deposit: { txHash: seen.txHash, key: seen.key, index: seen.index.toString() } }
	io.journal.write(next)
	io.report("deposited", { to: j.to, amount: j.amount, txHash: seen.txHash, key: seen.key, index: seen.index })
	return next
}

/** Claims once the message is in the tree; a claim the node already shows consumed is recorded, not sent again. */
async function claimStep(io: TopUpIo, l2: NonNullable<TopUpIo["l2"]>, j: TopUpJournal): Promise<void> {
	let state = await l2.claimState(j)
	if (state === "missing") state = await l2.waitClaimable(j)
	if (state === "nullified") return landed(io, j, j.claim?.txHash ?? "", "already-claimed")
	const proven = await l2.proveClaim(j)
	const sending = { ...j, claim: { txHash: proven.txHash, landed: false } }
	io.journal.write(sending)
	const out = await proven.send()
	if (out === "checkpointed") return landed(io, sending, proven.txHash, "claimed")
	throw new Error(`the claim ${proven.txHash} ended ${out}; a rerun reads the message's state before it sends another`)
}

function landed(io: TopUpIo, j: TopUpJournal, txHash: Hex | string, event: string): void {
	io.journal.write({ ...j, claim: { txHash: txHash as Hex, landed: true } })
	io.report(event, { to: j.to, amount: j.amount, claimTx: txHash })
}
