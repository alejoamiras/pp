/**
 * A Fee Juice top-up as a resumable sequence: mint the shortfall, approve, journal a fresh claim secret
 * and the deployer's nonce, deposit at that nonce, then claim. A rerun reads the journal and the chain and
 * continues from the first step not done; it never deposits for a journal whose deposit is on chain, and
 * never sends anything once the node shows the claim consumed at a checkpoint.
 */
import type { Hash, Hex } from "viem"
import { GuardError } from "./guards"
import type { JournalBinding, TopUpJournal } from "./sponsor"

/** The portal's event for one deposit: the L1→L2 message hash and its leaf index. */
export type DepositSeen = { txHash: Hash; key: Hex; index: bigint }

/**
 * What the node says of the claim's message: not in the tree yet, claimable, consumed only in a proposed
 * block, or consumed at a checkpointed or proven block.
 */
export type ClaimState = "missing" | "found" | "consuming" | "checkpointed" | "proven"

export type ClaimSend = "checkpointed" | "reverted" | "unresolved"

/** A deployer's nonce read at one block. */
type CountAt = { block: bigint; mined: number }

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
	/** The head and the finalized block with the deployer's count mined at each, and its pending count on every endpoint. */
	nonces(): Promise<CountAt & { pending: number; final: CountAt }>
	newSecret(): Promise<{ secret: Hex; secretHash: Hex }>
	/** The journal's deposit sent at its nonce and landed: its event, or `undefined` when it reverted. */
	deposit(j: TopUpJournal): Promise<{ txHash: Hash; seen?: DepositSeen }>
	/** The portal's event for the journal's recipient, amount and secret hash, in the deployer's transaction at its nonce. */
	findDeposit(j: TopUpJournal, toBlock: bigint | "latest"): Promise<DepositSeen | undefined>
	/** Absent in a deposit-only run. */
	l2?: {
		/** @throws GuardError unless the L2 deployer can send a transaction the SponsoredFPC pays for */
		preflight(): Promise<void>
		claimState(j: TopUpJournal): Promise<ClaimState>
		/** Whether the node still holds `txHash` unmined. */
		claimPending(txHash: Hex): Promise<boolean>
		/** Sleeps one poll; `false` once poll `round` would pass the longest wait. */
		pause(round: number): Promise<boolean>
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
	bind: JournalBinding
}

/** How far before the head the search for a deposit starts, past any reorganization a read endpoint may have seen. */
const REORG_MARGIN = 64n
/** While the message is missing, the deposit is looked for again every this many polls, in case a reorganization moved it. */
const REFIND_EVERY = 12
/** FeeJuice keeps balances as u128. */
const AMOUNT_CEILING = 2n ** 128n

const LANDED: readonly ClaimState[] = ["checkpointed", "proven"]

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
	const kept = await openJournal(io, req)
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
async function openJournal(io: TopUpIo, req: TopUpRequest): Promise<TopUpJournal | undefined | "claimed"> {
	const read = io.journal.read()
	if (!read) return undefined
	for (const k of ["chainId", "portal", "deployer"] as const)
		if (String(read[k]).toLowerCase() !== String(req.bind[k]).toLowerCase())
			throw new GuardError("journal", `the journal's ${k} is ${read[k]}, this run's is ${req.bind[k]}`)
	const j = read.claim?.landed ? await landedJournal(io, req, read) : read
	if (j === undefined || j === "claimed") return j
	if (req.fresh) throw new GuardError("journal", "the journal's top-up has not claimed yet; run without --new to finish it")
	if (BigInt(j.to) !== BigInt(req.to) || j.mints !== req.mints)
		throw new GuardError("journal", `the journal's top-up is ${j.mints} mints to ${j.to}; finish it with those before another`)
	return j
}

/**
 * A journal whose claim landed: done while the node, where there is one, still shows the message consumed at a
 * checkpoint, and archived under `--new`; reopened when a pruned block took the claim away.
 */
async function landedJournal(io: TopUpIo, req: TopUpRequest, j: TopUpJournal): Promise<TopUpJournal | undefined | "claimed"> {
	const claim = j.claim as NonNullable<TopUpJournal["claim"]>
	const state = await io.l2?.claimState(j)
	if (state !== undefined && !LANDED.includes(state)) {
		io.report("claim-reopened", { claimTx: claim.txHash, state })
		return { ...j, claim: { txHash: claim.txHash, landed: false } }
	}
	if (req.fresh) {
		io.report("journal-archived", { path: io.journal.archive("claimed") })
		return undefined
	}
	const fields = { to: j.to, amount: j.amount, claimTx: claim.txHash }
	io.report("already-claimed", state === undefined ? fields : { ...fields, proven: state === "proven" })
	return "claimed"
}

/** Deposits for a fresh top-up, or for a journal whose deposit is not on chain, and records its event. */
async function depositStep(io: TopUpIo, req: TopUpRequest, prepared: TopUpJournal | undefined): Promise<TopUpJournal> {
	const n = await io.nonces()
	if (prepared) {
		const seen = await io.findDeposit(prepared, n.block)
		if (seen) return record(io, prepared, seen, "deposited")
		if (n.mined > prepared.depositNonce) return voidOrWait(io, prepared, n)
	}
	if (n.pending !== n.mined)
		throw new GuardError("funds", `the deployer has ${n.pending - n.mined} transaction(s) waiting; rerun once they land`)
	if (prepared && n.mined !== prepared.depositNonce)
		throw new GuardError("journal", `the deployer's count is ${n.mined}, below the journal's deposit nonce ${prepared.depositNonce}`)
	await io.l2?.preflight()
	const j = prepared ?? (await prepare(io, req))
	await assertCanDeposit(io, BigInt(j.amount))
	const sent = await io.deposit(j)
	if (!sent.seen) {
		const to = io.journal.archive("reverted")
		throw new Error(`the deposit ${sent.txHash} reverted: nothing moved; ${to} holds its journal, and a rerun starts afresh`)
	}
	return record(io, j, sent.seen, "deposited")
}

/**
 * The journal's nonce is spent and its deposit not seen. Only a finalized block can say no deposit for this
 * secret will land: until the nonce is spent there with no deposit up to it, the journal stays.
 * @throws GuardError `journal` in every case but a deposit found at the finalized block
 */
async function voidOrWait(io: TopUpIo, j: TopUpJournal, n: CountAt & { final: CountAt }): Promise<TopUpJournal> {
	if (n.final.mined <= j.depositNonce)
		throw new GuardError(
			"journal",
			`nonce ${j.depositNonce} is spent at block ${n.block} and no deposit for this secret shows yet; rerun once that block is final`,
		)
	const seen = await io.findDeposit(j, n.final.block)
	if (seen) return record(io, j, seen, "deposited")
	const to = io.journal.archive("void")
	throw new GuardError(
		"journal",
		`nonce ${j.depositNonce} is spent at finalized block ${n.final.block} with no deposit for this secret: nothing moved; ${to} holds the void journal, and a rerun starts afresh`,
	)
}

/** Mints the shortfall and approves the amount, then journals the secret and the nonce the deposit will take. */
async function prepare(io: TopUpIo, req: TopUpRequest): Promise<TopUpJournal> {
	const amount = BigInt(req.mints) * req.mintAmount
	if (amount >= AMOUNT_CEILING) throw new GuardError("argv", `${req.mints} mints make ${amount}, past what FeeJuice can hold`)
	const mints = mintsFor(amount, await io.feeBalance(), req.mintAmount)
	for (let i = 0; i < mints; i++) io.report("minted", { mint: i + 1, of: mints, txHash: await io.mint() })
	if ((await io.allowance()) < amount) io.report("approved", { amount, txHash: await io.approve(amount) })
	const n = await io.nonces()
	if (n.pending !== n.mined)
		throw new GuardError("funds", `the deployer has ${n.pending - n.mined} transaction(s) waiting; rerun once they land`)
	const { secret, secretHash } = await io.newSecret()
	const j: TopUpJournal = {
		...req.bind,
		to: req.to,
		mints: req.mints,
		amount: amount.toString(),
		secret,
		secretHash,
		depositNonce: n.mined,
		fromBlock: (n.block > REORG_MARGIN ? n.block - REORG_MARGIN : 0n).toString(),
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

function record(io: TopUpIo, j: TopUpJournal, seen: DepositSeen, event: string): TopUpJournal {
	const next = { ...j, deposit: { txHash: seen.txHash, key: seen.key, index: seen.index.toString() } }
	io.journal.write(next)
	io.report(event, { to: j.to, amount: j.amount, txHash: seen.txHash, key: seen.key, index: seen.index })
	return next
}

/** The journal with its deposit as the chain shows it now; a reorganization can move the event to another index and key. */
async function refind(io: TopUpIo, j: TopUpJournal): Promise<TopUpJournal> {
	const seen = await io.findDeposit(j, "latest")
	const was = j.deposit
	if (!seen || (was && BigInt(was.key) === BigInt(seen.key) && BigInt(was.index) === seen.index)) return j
	return record(io, j, seen, "deposit-moved")
}

/** What the claim still waits on, or `undefined` once its message is consumed at a checkpoint or free to claim. */
async function waitingOn(l2: NonNullable<TopUpIo["l2"]>, j: TopUpJournal, state: ClaimState): Promise<string | undefined> {
	if (LANDED.includes(state)) return undefined
	if (state !== "found") return state
	return j.claim && (await l2.claimPending(j.claim.txHash)) ? "claimed by a pending transaction" : undefined
}

/**
 * Polls until the message is consumed at a checkpoint, or claimable with no claim of this journal still
 * pending on the node; while it is missing, the deposit is looked for again in case it moved.
 * @throws Error once the poll limit passes first
 */
async function settle(io: TopUpIo, l2: NonNullable<TopUpIo["l2"]>, start: TopUpJournal): Promise<{ j: TopUpJournal; state: ClaimState }> {
	let j = start
	for (let round = 0; ; round++) {
		const state = await l2.claimState(j)
		const wait = await waitingOn(l2, j, state)
		if (wait === undefined) return { j, state }
		if (state === "missing" && round % REFIND_EVERY === 0) j = await refind(io, j)
		if (!(await l2.pause(round))) throw new Error(`the claim's message ${j.deposit?.key} is still ${wait}; rerun later`)
	}
}

/**
 * Claims once the message is claimable and no claim of this journal is still pending on the node; a message
 * the node shows consumed at a checkpoint is recorded, not claimed again.
 */
async function claimStep(io: TopUpIo, l2: NonNullable<TopUpIo["l2"]>, start: TopUpJournal): Promise<void> {
	const { j, state } = await settle(io, l2, start)
	if (state !== "found") return landed(io, j, j.claim?.txHash ?? "", "already-claimed")
	const proven = await l2.proveClaim(j)
	const sending = { ...j, claim: { txHash: proven.txHash, landed: false } }
	io.journal.write(sending)
	const out = await proven.send()
	if (out === "checkpointed") return landed(io, sending, proven.txHash, "claimed")
	throw new Error(`the claim ${proven.txHash} ended ${out}; a rerun reads the message's state and this claim's before it sends another`)
}

function landed(io: TopUpIo, j: TopUpJournal, txHash: Hex | string, event: string): void {
	io.journal.write({ ...j, claim: { txHash: txHash as Hex, landed: true } })
	io.report(event, { to: j.to, amount: j.amount, claimTx: txHash })
}
