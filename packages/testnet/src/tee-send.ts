/**
 * The keyed send loop `deploy-tee-registry`, `tee-register` and `cosign-settle` share. Each transaction is simulated,
 * priced by a fixed fee policy, checked against the ledger's cap and the deployer's floor with nothing of the sender's in flight, signed
 * here, reserved in the ledger, and only then broadcast; its receipt counts once two confirmations deep on the
 * canonical chain, before the next is checked. The first transaction's checks all run before the key is read. Every
 * check reads one head that shows every send the ledger holds, by its hash.
 */
import { withFileLock } from "@pp/run-isolation/lock"
import {
	type Address,
	getContractAddress,
	type Hash,
	type Hex,
	isAddressEqual,
	keccak256,
	type LocalAccount,
	parseTransaction,
	type PublicClient,
	type TransactionReceipt,
} from "viem"
import { firstLine, GuardError } from "./errors"
import { LAG_POLLS, reread, retryableRead } from "./reread"
import { assertSpend, HeldLedger, type LedgerRow, programSpend } from "./sepolia-spend"

export { LAG_POLLS } from "./reread"

/** EIP-1559, explicit: a 0.1 gwei tip under a 0.25 gwei cap, and no send while the base fee is above 0.15 gwei. */
export const TIP_WEI = 100_000_000n
export const MAX_FEE_WEI = 250_000_000n
export const BASE_FEE_STOP_WEI = 150_000_000n
/**
 * EIP-7825's per-transaction gas cap, which holds every call. Under EIP-8037 it caps execution gas only, and gas past it
 * pays state gas from a reservoir, so a creation may carry more: the loop holds a creation within the latest block's gas
 * limit instead.
 */
export const TX_GAS_CAP = 16_777_216n
/** Blocks a send may stay unmined before the run stops with it as an obligation. */
export const PENDING_BLOCKS = 10n
export const CONFIRMATIONS = 2n

/** A call of the loop, within 2^24 gas. */
export type KeyedCall = { step: string; to: Address; data: Hex; gas: bigint }

/**
 * A creation of the loop: no recipient, at the address `creates` its nonce must put it at, since later creations'
 * constructors name it, and `check` saying what is wrong with the runtime code its simulation returns, or nothing.
 */
export type KeyedCreation = {
	step: string
	to: null
	data: Hex
	gas: bigint
	creates: Address
	check: (runtime: Hex) => string | undefined
}

export type KeyedTx = KeyedCall | KeyedCreation

type Head = { number: bigint; hash?: Hash | null; timestamp: bigint; baseFeePerGas?: bigint | null; gasLimit?: bigint }

export type SendIo = {
	/** Reads: the run's read endpoint. */
	l1: Pick<
		PublicClient,
		"getBlock" | "getBlockNumber" | "getBalance" | "getTransaction" | "getTransactionCount" | "getTransactionReceipt" | "call"
	>
	/**
	 * The read pool, asked only for the ledger's last send once the read endpoint no longer serves it, as an endpoint
	 * that keeps recent history only; a send the ledger settled is long final there.
	 */
	history?: Pick<PublicClient, "getTransaction" | "getTransactionReceipt">
	/** Broadcasts a signed transaction through the send endpoint and returns the hash it answers. */
	broadcast: (signed: Hex) => Promise<Hash>
	/** The deployment file's sender, which every check before the key read uses. */
	from: Address
	/** Reads the key; called once, after the first transaction's checks, inside the ledger's lock. */
	signer: () => LocalAccount
	chainId: number
	ledger: string
	run: string
	/** Before transaction `k`, with `left` transactions to go counting this one: the caller's own deadline, if any. */
	before?: (k: number, left: number, latest: Head) => void
	/** Inside the lock, once earlier sends are settled and before the first check: the caller's refusal from the ledger's rows. */
	admit?: (rows: readonly LedgerRow[]) => void
	pollMs?: number
	log: (line: string) => void
	now?: () => Date
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** gasLimit × maxFee of `txs[k..]`, the run's remaining ceiling from transaction `k`. */
export const remainingCeiling = (txs: readonly KeyedTx[], k: number): bigint =>
	txs.slice(k).reduce((sum, t) => sum + t.gas * MAX_FEE_WEI, 0n)

const row = (io: SendIo, step: string, kind: LedgerRow["kind"], tx: Hash, wei: bigint): LedgerRow => ({
	utc: (io.now?.() ?? new Date()).toISOString(),
	run: io.run,
	step,
	kind,
	tx,
	wei,
})

const receiptOf = (io: SendIo, hash: Hash) => io.l1.getTransactionReceipt({ hash }).catch(() => undefined)

/** Polls one settle may take, whatever the chain does: a read endpoint whose head stalls still ends the run. */
export const SETTLE_POLLS = 600

/** Every transaction's intrinsic gas: no real receipt reports less. */
const INTRINSIC_GAS = 21_000n

/**
 * What EIP-1559 charges the policy's transaction in a block of base fee `base`; `undefined` without one, or for a base
 * fee above the fee cap, at which no block can include it.
 */
function priceAt(base: bigint | null | undefined): bigint | undefined {
	if (base === null || base === undefined || base < 0n || base > MAX_FEE_WEI) return undefined
	return base + TIP_WEI < MAX_FEE_WEI ? base + TIP_WEI : MAX_FEE_WEI
}

/**
 * Whether `receipt` sits in the canonical block at its height: a block the endpoint returns, whose hash is the one the
 * receipt names. A canonical receipt must also charge between the intrinsic gas and the reserved limit, at exactly the
 * price that block's base fee and the signed fee policy imply.
 * @throws Error when the endpoint answers another transaction's receipt, or a canonical one charging what the signed
 * transaction and its block rule out; the send stays an obligation either way
 */
async function canonical(io: SendIo, hash: Hash, reserved: bigint, receipt: TransactionReceipt): Promise<boolean> {
	if (receipt.transactionHash.toLowerCase() !== hash.toLowerCase())
		throw new Error(`the read endpoint answered ${receipt.transactionHash}'s receipt for ${hash}: it stays an obligation`)
	const block = await io.l1.getBlock({ blockNumber: receipt.blockNumber }).catch(() => undefined)
	const at: unknown = block?.hash
	const named: unknown = receipt.blockHash
	if (typeof at !== "string" || typeof named !== "string" || at.toLowerCase() !== named.toLowerCase()) return false
	const { gasUsed, effectiveGasPrice } = receipt
	if (gasUsed < INTRINSIC_GAS || gasUsed * MAX_FEE_WEI > reserved || effectiveGasPrice !== priceAt(block?.baseFeePerGas))
		throw new Error(
			`${hash}'s receipt charges ${gasUsed} gas at ${effectiveGasPrice} wei, which its ${reserved} wei reservation and ` +
				`block ${receipt.blockNumber}'s base fee rule out: it stays an obligation`,
		)
	return true
}

/**
 * Whether the header `CONFIRMATIONS` above `receipt`'s block, read by number, descends from that block through parent
 * hashes, each link read by hash. A load-balanced endpoint can answer the receipt from one backend and the tip from
 * another on a different fork; only an unbroken chain of hashes puts the confirmations on the receipt's own fork.
 */
async function linked(io: SendIo, receipt: TransactionReceipt): Promise<boolean> {
	let header: Linked | undefined = await io.l1.getBlock({ blockNumber: receipt.blockNumber + CONFIRMATIONS }).catch(() => undefined)
	for (let k = 1n; header && k < CONFIRMATIONS; k++) header = await parentOf(io.l1, header)
	const parent: unknown = header?.parentHash
	return typeof parent === "string" && parent.toLowerCase() === receipt.blockHash.toLowerCase()
}

/** What a link reads of a header: its number, its own hash and its parent's. */
type Linked = { number?: bigint | null; hash?: Hash | null; parentHash?: unknown }

/** `block`'s parent, read by hash; none for a block that names no parent, since a read with no hash is the latest block. */
async function parentOf(l1: Pick<PublicClient, "getBlock">, block: Linked): Promise<Linked | undefined> {
	if (typeof block.parentHash !== "string") return undefined
	return l1.getBlock({ blockHash: block.parentHash as Hash }).catch(() => undefined)
}

/**
 * The block `CONFIRMATIONS` below the latest head, reached through parent hashes read by hash, so a state read there is
 * on the head's own fork, and at or past `minBlock`, the ledger's floor, so it shows every send the ledger holds. A
 * broken link, or a head a lagging backend serves below the floor, is read again, `pollMs` apart.
 * @throws GuardError `gas` when no head links that deep, at or past `minBlock`, after `polls` reads
 */
export async function confirmedHash(
	l1: Pick<PublicClient, "getBlock">,
	pollMs = 3_000,
	polls = LAG_POLLS,
	minBlock = 0n,
): Promise<{ hash: Hash; number: bigint }> {
	for (let poll = 1; ; poll++) {
		const confirmed = await confirmedBelow(l1, await l1.getBlock({ blockTag: "latest" }).catch(() => undefined), minBlock)
		if (confirmed) return confirmed
		if (poll >= polls)
			throw new GuardError(
				"gas",
				`the read endpoint's head links to no block ${CONFIRMATIONS} below it by hash, at or past block ${minBlock}, after ${polls} reads`,
			)
		await sleep(pollMs)
	}
}

/**
 * The block `CONFIRMATIONS` parents below `head`, walked by hash, when its height is at or past `minBlock`: a state read
 * there is on the head's own fork. Its height alone says nothing of which transactions it holds.
 */
async function confirmedBelow(
	l1: Pick<PublicClient, "getBlock">,
	head: Linked | undefined,
	minBlock: bigint,
): Promise<{ hash: Hash; number: bigint } | undefined> {
	let block = head
	for (let k = 0n; block && k < CONFIRMATIONS; k++) block = await parentOf(l1, block)
	const { hash, number } = block ?? {}
	return typeof hash === "string" && typeof number === "bigint" && number >= minBlock ? { hash, number } : undefined
}

/**
 * `hash`'s receipt once it is `CONFIRMATIONS` deep, its block still the canonical one at its height, and the header
 * that deep {@link linked} to it. A receipt off the canonical chain counts as none: a reorganization's is waited for
 * again, as is a link a lagging backend breaks. Past `PENDING_BLOCKS` of `from`, a receipt missing on {@link LAG_POLLS}
 * polls in a row stops the run, since one missing poll may be a backend behind it; so does none confirmed within
 * `SETTLE_POLLS` polls. The send itself is never repeated.
 * @throws GuardError `gas` naming the transaction, which stays an obligation; Error as {@link canonical}
 */
async function settled(io: SendIo, hash: Hash, from: bigint, reserved: bigint): Promise<TransactionReceipt> {
	let misses = 0
	for (let poll = 1; ; poll++) {
		const receipt = await receiptOf(io, hash)
		const tip = await io.l1.getBlockNumber()
		const onChain = receipt !== undefined && (await canonical(io, hash, reserved, receipt))
		if (onChain && tip >= receipt.blockNumber + CONFIRMATIONS && (await linked(io, receipt))) return receipt
		misses = !onChain && tip >= from + PENDING_BLOCKS ? misses + 1 : 0
		if (misses >= LAG_POLLS || poll >= SETTLE_POLLS)
			throw new GuardError(
				"gas",
				`${hash} has no canonical receipt ${CONFIRMATIONS} deep: it stays an obligation; nothing more is sent`,
			)
		await sleep(io.pollMs ?? 3_000)
	}
}

/**
 * Settles every reserve the ledger holds without a receipt: one that mined gets its receipt row once confirmed; one
 * that has not stays an obligation, and the run stops before sending anything more. Returns the highest block a settled
 * one confirmed in, or 0.
 * @throws GuardError `ledger` naming the transaction still open, or as {@link settled}
 */
async function reconcile(io: SendIo, ledger: HeldLedger): Promise<bigint> {
	let highest = 0n
	const rows = ledger.rows()
	for (const tx of programSpend(rows).open) {
		const reserved = rows.find((r) => r.kind === "reserve" && r.tx.toLowerCase() === tx.toLowerCase())?.wei ?? 0n
		const first = await receiptOf(io, tx)
		if (!first)
			throw new GuardError(
				"ledger",
				`${tx} is reserved in the ledger and has no receipt: it is an obligation; resolve it before any send`,
			)
		const receipt = await settled(io, tx, first.blockNumber, reserved)
		ledger.append(row(io, "reconcile", "receipt", tx, receipt.gasUsed * receipt.effectiveGasPrice))
		io.log(`reconciled ${tx}: mined in block ${receipt.blockNumber}`)
		if (receipt.blockNumber > highest) highest = receipt.blockNumber
	}
	return highest
}

/**
 * What every read must show before a check counts: a head at or past `block`, and the sender's nonce at it `nonce`,
 * or at least `nonce` while `exact` is false. Every send of the deployer key goes through the ledger, so a view below
 * the floor is a backend behind it; a higher nonce at the run's start is a send off the ledger, which only this run's
 * own sends rule out.
 */
export type Floor = { block: bigint; nonce: number; exact: boolean }

/**
 * `hash`'s transaction and receipt as `l1` serves them, or nothing while it serves either not.
 * @throws GuardError `ledger` when either answer names another hash, as {@link canonical} refuses another receipt: an
 * earlier send of the deployer would set a lower floor (hardening)
 */
async function servedSend(l1: NonNullable<SendIo["history"]>, hash: Hash) {
	const [tx, receipt] = await Promise.all([
		l1.getTransaction({ hash }).catch(() => undefined),
		l1.getTransactionReceipt({ hash }).catch(() => undefined),
	])
	if (!tx || !receipt) return undefined
	for (const named of [tx.hash, receipt.transactionHash])
		if (named.toLowerCase() !== hash.toLowerCase())
			throw new GuardError("ledger", `an endpoint answered ${named} for the ledger's last send ${hash}`)
	return { tx, receipt }
}

/** `hash`'s transaction and receipt from the read endpoint, read again while a backend behind it lacks them. */
async function polledSend(io: SendIo, hash: Hash) {
	for (let poll = 1; ; poll++) {
		const found = await servedSend(io.l1, hash)
		if (found || poll >= LAG_POLLS) return found
		await sleep(io.pollMs ?? 3_000)
	}
}

/**
 * The floor the ledger's last send sets, read by its hash: its block, at least `settledBlock`, and the nonce after it
 * as the signed transaction carries it, which no backend's lag can change. A backend that does not serve it yet is
 * read again, and once the read endpoint has read it {@link LAG_POLLS} times without it, the read pool is asked once.
 * An empty ledger sets none.
 * @throws GuardError `ledger` when that send is another sender's, or neither serves it
 */
async function ledgerFloor(io: SendIo, rows: readonly LedgerRow[], settledBlock: bigint): Promise<Floor> {
	const last = rows.findLast((r) => r.kind === "receipt")
	if (!last) return { block: settledBlock, nonce: 0, exact: false }
	const found = (await polledSend(io, last.tx)) ?? (io.history ? await servedSend(io.history, last.tx) : undefined)
	if (!found)
		throw new GuardError(
			"ledger",
			`neither the read endpoint nor the read pool serves the ledger's last send ${last.tx} and its receipt`,
		)
	const { tx, receipt } = found
	if (!isAddressEqual(tx.from, io.from))
		throw new GuardError("ledger", `the ledger's last send ${last.tx} is ${tx.from}'s, not the deployer ${io.from}'s`)
	return { block: receipt.blockNumber > settledBlock ? receipt.blockNumber : settledBlock, nonce: tx.nonce + 1, exact: false }
}

/** Settles the ledger's open reserves, then reads the floor its last send sets. */
async function settledFloor(io: SendIo, ledger: HeldLedger): Promise<Floor> {
	const top = await reconcile(io, ledger)
	return ledgerFloor(io, ledger.rows(), top)
}

/**
 * Holds `<ledger>.lock` and settles the ledger's open reserves, for a command that may find its work already done and
 * send nothing: it reports only once no obligation of an earlier run is left open. Returns the floor the ledger sets,
 * which the command's reads before {@link sendAll} must reach.
 * @throws GuardError `ledger` while another run holds the lock, or as {@link reconcile} and {@link ledgerFloor}
 */
export async function reconcileOnly(io: SendIo): Promise<Floor> {
	return held(io, (ledger) => settledFloor(io, ledger))
}

/** The signed bytes say what was asked: this chain, nonce, target (none for a creation) and data, no value or access list, the policy's fees. */
function assertSigned(signed: Hex, io: SendIo, tx: KeyedTx, nonce: number): void {
	const s = parseTransaction(signed)
	const target = tx.to === null ? s.to === undefined || s.to === null : s.to?.toLowerCase() === tx.to.toLowerCase()
	const ok =
		s.type === "eip1559" &&
		s.chainId === io.chainId &&
		s.nonce === nonce &&
		target &&
		(s.data ?? "0x").toLowerCase() === tx.data.toLowerCase() &&
		(s.value ?? 0n) === 0n &&
		(s.accessList ?? []).length === 0 &&
		s.gas === tx.gas &&
		s.maxFeePerGas === MAX_FEE_WEI &&
		s.maxPriorityFeePerGas === TIP_WEI
	if (!ok) throw new Error(`the signed ${tx.step} transaction is not the one asked for`)
}

/** The caller's deadline for `txs[k]` and the base-fee stop, held to a head already known to be fresh. */
function policy(io: SendIo, txs: readonly KeyedTx[], k: number, head: Head): void {
	io.before?.(k, txs.length - k, head)
	const base = head.baseFeePerGas
	if (base === null || base === undefined || base > BASE_FEE_STOP_WEI)
		throw new GuardError("fees", `the latest base fee ${base ?? "unknown"} wei is above ${BASE_FEE_STOP_WEI}; nothing more is sent`)
}

/** `read` at a fresh head's hash, re-read while its backend lacks the block; a backend that never serves it stops the run. */
const atHead = <T>(io: SendIo, head: { number: bigint; hash: Hash }, read: () => Promise<T>): Promise<T> =>
	reread(read, io.pollMs).catch((e) => {
		if (!retryableRead(e)) throw e
		throw new GuardError("gas", `the read endpoint serves no state at block ${head.number} (${head.hash}): ${firstLine(e)}`)
	})

/** The simulation at the gas limit, at the checked head's hash, and what it returns held to the transaction's check. */
async function simulate(io: SendIo, tx: KeyedTx, head: { number: bigint; hash: Hash }): Promise<void> {
	const target = tx.to === null ? {} : { to: tx.to }
	const call = () => io.l1.call({ account: io.from, ...target, data: tx.data, gas: tx.gas, blockHash: head.hash })
	const { data } = await atHead(io, head, call).catch((e) => {
		if (e instanceof GuardError) throw e
		throw new GuardError("simulate", `${tx.step} would revert at block ${head.number}: ${firstLine(e)}`)
	})
	const problem = tx.to === null ? tx.check(data ?? "0x") : undefined
	if (problem) throw new GuardError("simulate", `${tx.step} at block ${head.number}: ${problem}`)
}

/** `read`'s answer; nothing when a backend lacks the block it names. */
const unlessMissing = <T>(read: Promise<T>): Promise<T | undefined> =>
	read.catch((e) => {
		if (retryableRead(e)) return undefined
		throw e
	})

/** The sender's nonce at block `blockHash`; nothing when a backend lacks that block. */
const nonceAt = (io: SendIo, blockHash: Hash): Promise<number | undefined> =>
	unlessMissing(io.l1.getTransactionCount({ address: io.from, blockHash }))

/**
 * What one head shows of the floor: the sender's nonce at its hash and the pending count, and the block
 * {@link CONFIRMATIONS} parents below it, walked by hash. The view is fresh when the head's height is at or past
 * `floor.block`, its nonce meets the floor (at least `floor.nonce`, exactly it when `floor.exact`) with a pending count
 * no lower, and that confirmed block's height is at or past `floor.block` and its own nonce, read at its hash, meets
 * the floor too. A nonce is what shows a block holds the ledger's sends: a fork can hold the last one at another height.
 */
async function viewAt(io: SendIo, head: Head, floor: Floor) {
	const none = { nonce: undefined, pending: undefined, confirmed: undefined, fresh: false }
	if (head.number < floor.block || typeof head.hash !== "string") return none
	const meets = (n: number | undefined) => n !== undefined && (floor.exact ? n === floor.nonce : n >= floor.nonce)
	const [nonce, pending] = await Promise.all([
		nonceAt(io, head.hash),
		unlessMissing(io.l1.getTransactionCount({ address: io.from, blockTag: "pending" })),
	])
	if (nonce === undefined || pending === undefined) return none
	const confirmed = meets(nonce) && pending >= nonce ? await confirmedBelow(io.l1, head, floor.block) : undefined
	const fresh = confirmed !== undefined && meets(await nonceAt(io, confirmed.hash))
	return { nonce, pending, confirmed, fresh }
}

/**
 * The latest head, the sender's nonce at its hash and its pending count, once they show the floor: a head at or past
 * `floor.block` whose block {@link CONFIRMATIONS} parents below is too, the nonce the floor sets, and a pending count
 * no lower. A load-balanced endpoint can answer from a
 * backend behind them, and a view that misses a confirmed send would sign at its nonce. The caller's deadline and the
 * fee stop are held to that head only, never to a stale one the loop waits out.
 * @throws GuardError `gas` when the view has not caught up after {@link LAG_POLLS} reads, before anything is reserved;
 * `fees` or the caller's own on the fresh head
 */
async function freshView(io: SendIo, txs: readonly KeyedTx[], k: number, floor: Floor) {
	for (let poll = 1; ; poll++) {
		const head: Head = await io.l1.getBlock({ blockTag: "latest" })
		const { nonce, pending, confirmed, fresh } = await viewAt(io, head, floor)
		if (fresh && confirmed && nonce !== undefined && pending !== undefined && typeof head.hash === "string") {
			policy(io, txs, k, head)
			return { head: { ...head, hash: head.hash }, confirmed, nonce, pending }
		}
		if (poll >= LAG_POLLS)
			throw new GuardError(
				"gas",
				`the read endpoint stays behind the ledger's sends (head ${head.number}, and the block ${CONFIRMATIONS} below it, for block ${floor.block}, nonce ` +
					`${nonce ?? "unread"} for ${floor.exact ? "" : "at least "}${floor.nonce}, pending ${pending ?? "unread"}); nothing more is sent`,
			)
		await sleep(io.pollMs ?? 3_000)
	}
}

/**
 * The latest head once it is at or past `block`, held to the caller's deadline and the fee stop: an older head a
 * lagging backend serves is read again rather than judged.
 * @throws GuardError `gas` when the head stays behind after {@link LAG_POLLS} reads; `fees` or the caller's own
 */
async function policyFrom(io: SendIo, txs: readonly KeyedTx[], k: number, block: bigint): Promise<void> {
	for (let poll = 1; ; poll++) {
		const head: Head = await io.l1.getBlock({ blockTag: "latest" })
		if (head.number >= block) return policy(io, txs, k, head)
		if (poll >= LAG_POLLS)
			throw new GuardError(
				"gas",
				`the read endpoint's head ${head.number} stays behind the checked block ${block}; nothing more is sent`,
			)
		await sleep(io.pollMs ?? 3_000)
	}
}

/**
 * One transaction's checks, all at one fresh head's hash: deadline, base fee, gas limit, simulation, nothing open,
 * nonce and cap; the balance floor also at the block {@link CONFIRMATIONS} parents below it.
 */
async function preflight(io: SendIo, ledger: HeldLedger, txs: readonly KeyedTx[], k: number, floor: Floor) {
	const tx = txs[k] as KeyedTx
	if (tx.gas <= 0n || (tx.to !== null && tx.gas > TX_GAS_CAP)) throw new Error(`${tx.step}'s gas limit ${tx.gas} is outside (0, 2^24]`)
	const { head, confirmed, nonce, pending } = await freshView(io, txs, k, floor)
	if (tx.to === null && (head.gasLimit === undefined || tx.gas > head.gasLimit))
		throw new GuardError("gas", `${tx.step}'s gas limit ${tx.gas} is above the latest block's ${head.gasLimit ?? "unknown"}`)
	await simulate(io, tx, head)
	const rows = ledger.rows()
	const open = programSpend(rows).open
	if (open.length) throw new GuardError("ledger", `${open.join(", ")} is reserved with no receipt; nothing more is sent`)
	if (pending !== nonce)
		throw new GuardError("gas", `the sender has ${pending - nonce} transaction(s) in flight (nonce ${nonce}, pending ${pending})`)
	const at = getContractAddress({ from: io.from, nonce: BigInt(nonce) })
	if (tx.to === null && !isAddressEqual(at, tx.creates))
		throw new GuardError(
			"gas",
			`nonce ${nonce} would create ${tx.step} at ${at}, not the planned ${tx.creates}: another send moved the sender's nonce`,
		)
	// The lower of the head's balance and the confirmed block's: a credit a short reorganization can take back never
	// pays for a send.
	const balanceAt = (b: { number: bigint; hash: Hash }) => atHead(io, b, () => io.l1.getBalance({ address: io.from, blockHash: b.hash }))
	const [atTip, atConfirmed] = [await balanceAt(head), await balanceAt(confirmed)]
	assertSpend({ rows, balance: atTip < atConfirmed ? atTip : atConfirmed, remainingCeiling: remainingCeiling(txs, k) })
	return { nonce, head: head.number }
}

/**
 * Signs `txs[k]` at `nonce`, checks the bytes, and holds the deadline and the fee stop once more before the broadcast,
 * on a head at or past the `checked` one.
 */
async function signed(io: SendIo, account: LocalAccount, txs: readonly KeyedTx[], k: number, nonce: number, checked: bigint): Promise<Hex> {
	const tx = txs[k] as KeyedTx
	const raw = await account.signTransaction({
		type: "eip1559",
		chainId: io.chainId,
		nonce,
		...(tx.to === null ? {} : { to: tx.to }),
		data: tx.data,
		gas: tx.gas,
		value: 0n,
		maxFeePerGas: MAX_FEE_WEI,
		maxPriorityFeePerGas: TIP_WEI,
	})
	assertSigned(raw, io, tx, nonce)
	await policyFrom(io, txs, k, checked)
	return raw
}

/** How long a run's ledger lock may go unrenewed before another host's run takes it; a dead holder's on this host goes at once. */
const LEDGER_LOCK_STALE_MS = 120_000
/** Long enough to retry once a dead holder's lock is reclaimed: the reclaim itself returns without the lock. */
const LEDGER_LOCK_WAIT_MS = 1_000

/**
 * Sends `txs` in order, each after its checks, and returns their confirmed receipts, holding `<ledger>.lock` and one
 * descriptor of the ledger throughout so two runs never both pass the cap on the same spend. The key is read once the
 * first transaction's checks pass. A reverted transaction keeps its receipt row and ends the run. Every check waits for
 * a head at or past the floor the ledger sets and `start.block`, where the caller planned `txs`.
 * @throws GuardError `ledger` while another run holds the lock; `fees`, `gas`, `ledger`, `simulate`, `spend` or the
 * caller's own before the transaction it names is signed; `account` when the key is not `from`'s; `gas` for a send
 * left unmined; Error for a revert, naming its hash
 */
export async function sendAll(io: SendIo, txs: readonly KeyedTx[], start?: Pick<Floor, "block">): Promise<TransactionReceipt[]> {
	return held(io, (ledger) => sendHeld(io, ledger, txs, start?.block ?? 0n))
}

async function held<T>(io: SendIo, run: (ledger: HeldLedger) => Promise<T>): Promise<T> {
	const out = await withFileLock(`${io.ledger}.lock`, { staleMs: LEDGER_LOCK_STALE_MS, waitMs: LEDGER_LOCK_WAIT_MS }, async () => {
		const ledger = HeldLedger.open(io.ledger)
		try {
			return await run(ledger)
		} finally {
			ledger.close()
		}
	})
	if (!out) throw new GuardError("ledger", `another run holds ${io.ledger}.lock; rerun once it ends`)
	return out.value
}

/** A send endpoint's refusal of a gas limit, in geth's, reth's and anvil's words. */
const GAS_LIMIT_REFUSED =
	/gas limit too high|intrinsic gas too high|gas limit reached|exceeds block gas limit|exceeds max transaction gas limit|exceeds the limit allowed for the block/i

/**
 * Broadcasts `raw`. An endpoint that refuses its gas limit stops the run: nothing is retried with less gas, and the
 * reserve stays an obligation until the owner resolves it.
 * @throws GuardError `gas` for that refusal; the endpoint's error otherwise
 */
async function broadcast(io: SendIo, raw: Hex, tx: KeyedTx, hash: Hash): Promise<Hash> {
	try {
		return await io.broadcast(raw)
	} catch (e) {
		const text = e instanceof Error ? `${e.message} ${(e as { details?: unknown }).details ?? ""}` : String(e)
		if (!GAS_LIMIT_REFUSED.test(text)) throw e
		throw new GuardError(
			"gas",
			`the send endpoint refused ${tx.step}'s gas limit ${tx.gas}: ${firstLine(e)}; it is not retried with less gas, and ${hash} ` +
				"stays reserved, an obligation to resolve before any send",
		)
	}
}

/** `floor`, its block raised to at least `block`. */
const raised = (floor: Floor, block: bigint): Floor => (block > floor.block ? { ...floor, block } : floor)

/** The log line of a confirmed send; a creation's names the address it created, as soon as its receipt confirms. */
function minedLine(tx: KeyedTx, r: TransactionReceipt): string {
	const created = tx.to === null ? `, created ${r.contractAddress ?? "nothing"}` : ""
	return `${tx.step}: mined ${r.transactionHash} in block ${r.blockNumber}, gas ${r.gasUsed}, ${CONFIRMATIONS} confirmations${created}`
}

async function sendHeld(io: SendIo, ledger: HeldLedger, txs: readonly KeyedTx[], planned: bigint): Promise<TransactionReceipt[]> {
	const top = await reconcile(io, ledger)
	io.admit?.(ledger.rows())
	let floor = raised(await ledgerFloor(io, ledger.rows(), top), planned)
	let checked = await preflight(io, ledger, txs, 0, floor)
	const account = io.signer()
	if (account.address.toLowerCase() !== io.from.toLowerCase())
		throw new GuardError("account", `the deployer key is for ${account.address}, the file expects ${io.from}`)
	const receipts: TransactionReceipt[] = []
	for (const [k, tx] of txs.entries()) {
		if (k > 0) checked = await preflight(io, ledger, txs, k, floor)
		const { nonce } = checked
		const raw = await signed(io, account, txs, k, nonce, checked.head)
		const hash = keccak256(raw)
		// The pending window starts no earlier than the checked head, whatever a lagging tip says.
		const tip = await io.l1.getBlockNumber()
		const from = tip > checked.head ? tip : checked.head
		const reserved = tx.gas * MAX_FEE_WEI
		ledger.append(row(io, tx.step, "reserve", hash, reserved))
		io.log(`${tx.step}: reserved ${hash} (nonce ${nonce}, gas ${tx.gas})`)
		const answered = await broadcast(io, raw, tx, hash)
		if (answered.toLowerCase() !== hash.toLowerCase()) throw new Error(`the send endpoint answered ${answered} for ${hash}`)
		const receipt = await settled(io, hash, from, reserved)
		ledger.append(row(io, tx.step, "receipt", hash, receipt.gasUsed * receipt.effectiveGasPrice))
		if (receipt.status !== "success") throw new Error(`${tx.step} reverted in ${hash} (block ${receipt.blockNumber})`)
		io.log(minedLine(tx, receipt))
		receipts.push(receipt)
		floor = { ...raised(floor, receipt.blockNumber), nonce: nonce + 1, exact: true }
	}
	return receipts
}
