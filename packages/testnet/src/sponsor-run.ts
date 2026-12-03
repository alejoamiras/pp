/**
 * A Fee Juice top-up as a resumable sequence: mint the shortfall, approve, journal a fresh claim secret
 * and the deployer's nonce, deposit at that nonce, then claim. A rerun reads the journal and the chain and
 * continues from the first step not done; it never deposits for a journal whose deposit is on chain, and
 * never sends anything once the node shows the claim consumed at a checkpoint.
 */
import type { Hash, Hex } from "viem"
import { GuardError } from "./guards"
import type { JournalBinding, TopUpJournal } from "./sponsor"

/** The portal's event for one deposit: the L1→L2 message hash, its leaf index and the L1 block it landed in. */
export type DepositSeen = { txHash: Hash; key: Hex; index: bigint; block: bigint }

/**
 * What the node says of the claim's message: not in the tree yet, claimable, consumed only in a proposed
 * block, or consumed at a checkpointed, proven or finalized block.
 */
export type ClaimState = "missing" | "found" | "consuming" | "checkpointed" | "proven" | "finalized"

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
	/** The hash a deposit carries for `secret`; `undefined` for a secret that is no field element. */
	secretHash(secret: Hex): Promise<Hex | undefined>
	/** The journal's deposit sent at its nonce and landed: its event, or `undefined` when it reverted. */
	deposit(j: TopUpJournal): Promise<{ txHash: Hash; seen?: DepositSeen }>
	/** The portal's event for the journal's recipient, amount and secret hash, in the deployer's transaction at its nonce. */
	findDeposit(j: TopUpJournal, toBlock: bigint | "latest"): Promise<DepositSeen | undefined>
	/** Whether the read endpoint serves a receipt for `txHash`. */
	hasReceipt(txHash: Hash): Promise<boolean>
	/** Absent in a deposit-only run. */
	l2?: {
		/** @throws GuardError unless this run's payer can pay for the claim of a deposit of `amount` to `to` */
		preflight(to: Hex, amount: bigint): Promise<void>
		claimState(j: TopUpJournal): Promise<ClaimState>
		/** Whether the node still holds `txHash` unmined or only in a proposed block. */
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

const LANDED: readonly ClaimState[] = ["checkpointed", "proven", "finalized"]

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
		const now = j === kept ? await refind(io, j) : j
		io.report("claim-pending", { to: now.to, amount: now.amount, key: now.deposit?.key ?? "" })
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
	await assertSecret(io, read)
	const j = read.claim?.landed ? await landedJournal(io, req, read) : read
	if (j === undefined || j === "claimed") return j
	if (req.fresh) throw new GuardError("journal", "the journal's top-up has not claimed yet; run without --new to finish it")
	if (!sameTopUp(j, req))
		throw new GuardError("journal", `the journal's top-up is ${j.mints} mints to ${j.to}; finish it with those before another`)
	return j
}

/**
 * The deposit carries the journal's secret hash and the claim proves its secret, so a pair that no longer
 * matches would deposit, or claim, what no claim can land.
 * @throws GuardError `journal` unless the journal's secret hashes to its secret hash
 */
async function assertSecret(io: TopUpIo, j: TopUpJournal): Promise<void> {
	const hash = await io.secretHash(j.secret)
	if (hash === undefined || hash.toLowerCase() !== String(j.secretHash).toLowerCase())
		throw new GuardError(
			"journal",
			"the journal's secret does not hash to its secretHash, so no claim of its deposit could land: the file changed after a run wrote it, and nothing is sent from it",
		)
}

const sameTopUp = (j: TopUpJournal, req: TopUpRequest) => BigInt(j.to) === BigInt(req.to) && j.mints === req.mints

/** The claim's hash as a report field, when this journal's run sent it. */
const claimTx = (j: TopUpJournal): Record<string, Hex> => (j.claim?.txHash ? { claimTx: j.claim.txHash } : {})

/**
 * A journal whose claim landed: done while the node, where there is one, still shows the message consumed at a
 * checkpoint, and archived under `--new` once it shows it finalized; reopened, and written so, when a pruned
 * block took the claim away.
 * @throws GuardError `journal` for argv naming another top-up without `--new`, or `--new` before finality
 */
async function landedJournal(io: TopUpIo, req: TopUpRequest, j: TopUpJournal): Promise<TopUpJournal | undefined | "claimed"> {
	const state = await io.l2?.claimState(j)
	if (state !== undefined && !LANDED.includes(state)) {
		io.report("claim-reopened", { ...claimTx(j), state })
		const reopened = { ...j, claim: { ...j.claim, landed: false } }
		io.journal.write(reopened)
		return reopened
	}
	if (req.fresh) {
		// Below finality an Ethereum reorganization can still take the claim's block away, and with it archived nothing would claim the deposit.
		if (state !== "finalized")
			throw new GuardError(
				"journal",
				state === undefined
					? "--new needs the node to show the claim finalized, and a deposit-only run reads no claim"
					: `the claim is ${state} and not finalized yet; rerun --new once it is`,
			)
		io.report("journal-archived", { path: io.journal.archive("claimed") })
		return undefined
	}
	// Another top-up typed without --new would otherwise end here as if it were done.
	if (!sameTopUp(j, req))
		throw new GuardError(
			"journal",
			`the journal's top-up of ${j.mints} mints to ${j.to} landed; start another with --new once the node shows it finalized`,
		)
	const fields = { to: j.to, amount: j.amount, ...claimTx(j) }
	io.report("already-claimed", state === undefined ? fields : { ...fields, state })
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
	await io.l2?.preflight(req.to, prepared ? BigInt(prepared.amount) : BigInt(req.mints) * req.mintAmount)
	const j = prepared ?? (await prepare(io, req))
	await assertCanDeposit(io, BigInt(j.amount))
	const sent = await io.deposit(j)
	// A reorganization can still bring back a deposit at this nonce, so the journal stays for the rerun's finality check.
	if (!sent.seen)
		throw new Error(
			`the deposit ${sent.txHash} reverted; the journal stays, and a rerun voids it once its nonce is spent at a finalized block`,
		)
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
	const next = { ...j, deposit: { txHash: seen.txHash, key: seen.key, index: seen.index.toString(), block: seen.block.toString() } }
	io.journal.write(next)
	io.report(event, { to: j.to, amount: j.amount, txHash: seen.txHash, key: seen.key, index: seen.index })
	return next
}

/**
 * The journal with its deposit as the chain shows it now; a reorganization can move the event to another index
 * and key, or drop it and free its nonce.
 * @throws GuardError `journal` once the deposit is gone and its nonce free, with the deposit dropped from the journal
 */
async function refind(io: TopUpIo, j: TopUpJournal): Promise<TopUpJournal> {
	const seen = await io.findDeposit(j, "latest")
	const was = j.deposit
	if (seen) {
		const same = was && BigInt(was.key) === BigInt(seen.key) && BigInt(was.index) === seen.index && BigInt(was.block) === seen.block
		return same ? j : record(io, j, seen, "deposit-moved")
	}
	const n = await io.nonces()
	if (n.mined > j.depositNonce) return j
	// An endpoint behind the deposit's block, or one still serving its receipt, has not seen it leave.
	if (was && (n.block < BigInt(was.block) || (await io.hasReceipt(was.txHash)))) return j
	const { deposit: _, ...unsent } = j
	io.journal.write(unsent)
	throw new GuardError(
		"journal",
		`the deposit ${was?.txHash} left the chain and nonce ${j.depositNonce} is free; a rerun sends it again at that nonce with the same secret`,
	)
}

/** What the claim still waits on, or `undefined` once its message is consumed at a checkpoint or free to claim. */
async function waitingOn(l2: NonNullable<TopUpIo["l2"]>, j: TopUpJournal, state: ClaimState): Promise<string | undefined> {
	if (LANDED.includes(state)) return undefined
	if (state !== "found") return state
	return j.claim?.txHash && (await l2.claimPending(j.claim.txHash)) ? "claimed by a pending transaction" : undefined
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
	if (state !== "found") return landed(io, j, "already-claimed")
	const proven = await l2.proveClaim(j)
	const sending = { ...j, claim: { txHash: proven.txHash, landed: false } }
	io.journal.write(sending)
	const out = await proven.send()
	if (out === "checkpointed") return landed(io, sending, "claimed")
	throw new Error(`the claim ${proven.txHash} ended ${out}; a rerun reads the message's state and this claim's before it sends another`)
}

function landed(io: TopUpIo, j: TopUpJournal, event: string): void {
	const done = { ...j, claim: { ...j.claim, landed: true } }
	io.journal.write(done)
	io.report(event, { to: j.to, amount: j.amount, ...claimTx(done) })
}
