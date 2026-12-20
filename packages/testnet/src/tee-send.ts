/**
 * The keyed send loop `tee-register` and `cosign-settle` share. Each transaction is simulated, priced by a fixed fee
 * policy, checked against the ledger's cap and the deployer's floor with nothing of the sender's in flight, signed
 * here, reserved in the ledger, and only then broadcast; its receipt and two confirmations come before the next.
 */
import { closeSync } from "node:fs"
import { withFileLock } from "@pp/run-isolation/lock"
import {
	type Address,
	type Hash,
	type Hex,
	keccak256,
	type LocalAccount,
	parseTransaction,
	type PublicClient,
	type TransactionReceipt,
} from "viem"
import { GuardError } from "./errors"
import { appendRow, assertSpend, type LedgerRow, openLedger, programSpend } from "./sepolia-spend"

/** EIP-1559, explicit: a 0.1 gwei tip under a 0.25 gwei cap, and no send while the base fee is above 0.15 gwei. */
export const TIP_WEI = 100_000_000n
export const MAX_FEE_WEI = 250_000_000n
export const BASE_FEE_STOP_WEI = 150_000_000n
/** EIP-7825's per-transaction gas cap. */
export const TX_GAS_CAP = 16_777_216n
/** Blocks a send may stay unmined before the run stops with it as an obligation. */
export const PENDING_BLOCKS = 10n
export const CONFIRMATIONS = 2n

export type KeyedTx = { step: string; to: Address; data: Hex; gas: bigint }

export type SendIo = {
	/** Reads: the run's read endpoint. */
	l1: Pick<PublicClient, "getBlock" | "getBlockNumber" | "getBalance" | "getTransactionCount" | "getTransactionReceipt" | "call">
	/** Broadcasts a signed transaction through the send endpoint and returns the hash it answers. */
	broadcast: (signed: Hex) => Promise<Hash>
	account: LocalAccount
	chainId: number
	ledger: string
	run: string
	/** Before transaction `k`, with `left` transactions to go counting this one: the caller's own deadline, if any. */
	before?: (k: number, left: number, latest: { number: bigint; timestamp: bigint }) => void
	pollMs?: number
	log: (line: string) => void
	now?: () => Date
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** gasLimit × maxFee of `txs[k..]`, the run's remaining ceiling from transaction `k`. */
export const remainingCeiling = (txs: readonly KeyedTx[], k: number): bigint =>
	txs.slice(k).reduce((sum, t) => sum + t.gas * MAX_FEE_WEI, 0n)

function withLedger<T>(io: SendIo, f: (fd: number, rows: LedgerRow[]) => T): T {
	const { fd, rows } = openLedger(io.ledger)
	try {
		return f(fd, rows)
	} finally {
		closeSync(fd)
	}
}

const row = (io: SendIo, step: string, kind: LedgerRow["kind"], tx: Hash, wei: bigint): LedgerRow => ({
	utc: (io.now?.() ?? new Date()).toISOString(),
	run: io.run,
	step,
	kind,
	tx,
	wei,
})

/**
 * Settles every reserve the ledger holds without a receipt: one that mined gets its receipt row; one that has not
 * stays an obligation, and the run stops before sending anything more.
 * @throws GuardError `ledger` naming the transaction still open
 */
export async function reconcile(io: SendIo): Promise<void> {
	const open = withLedger(io, (_fd, rows) => programSpend(rows).open)
	for (const tx of open) {
		const receipt = await io.l1.getTransactionReceipt({ hash: tx }).catch(() => undefined)
		if (!receipt)
			throw new GuardError(
				"ledger",
				`${tx} is reserved in the ledger and has no receipt: it is an obligation; resolve it before any send`,
			)
		withLedger(io, (fd) => appendRow(fd, row(io, "reconcile", "receipt", tx, receipt.gasUsed * receipt.effectiveGasPrice)))
		io.log(`reconciled ${tx}: mined in block ${receipt.blockNumber}`)
	}
}

/** The signed bytes say what was asked: this chain, this nonce and target, no value, the policy's fees and gas. */
function assertSigned(signed: Hex, io: SendIo, tx: KeyedTx, nonce: number): void {
	const s = parseTransaction(signed)
	const ok =
		s.type === "eip1559" &&
		s.chainId === io.chainId &&
		s.nonce === nonce &&
		s.to?.toLowerCase() === tx.to.toLowerCase() &&
		(s.value ?? 0n) === 0n &&
		s.gas === tx.gas &&
		s.maxFeePerGas === MAX_FEE_WEI &&
		s.maxPriorityFeePerGas === TIP_WEI
	if (!ok) throw new Error(`the signed ${tx.step} transaction is not the one asked for`)
}

async function mined(io: SendIo, hash: Hash, from: bigint): Promise<TransactionReceipt> {
	for (;;) {
		const receipt = await io.l1.getTransactionReceipt({ hash }).catch(() => undefined)
		if (receipt) return receipt
		if ((await io.l1.getBlockNumber()) >= from + PENDING_BLOCKS)
			throw new GuardError("gas", `${hash} is unmined after ${PENDING_BLOCKS} blocks: it stays an obligation; nothing more is sent`)
		await sleep(io.pollMs ?? 3_000)
	}
}

async function confirmed(io: SendIo, block: bigint): Promise<void> {
	while ((await io.l1.getBlockNumber()) < block + CONFIRMATIONS) await sleep(io.pollMs ?? 3_000)
}

/** One transaction's checks, all against the latest block: deadline, base fee, simulation, nonce, cap and floor. */
async function preflight(io: SendIo, txs: readonly KeyedTx[], k: number): Promise<number> {
	const tx = txs[k] as KeyedTx
	if (tx.gas <= 0n || tx.gas > TX_GAS_CAP) throw new Error(`${tx.step}'s gas limit ${tx.gas} is outside (0, 2^24]`)
	const latest = await io.l1.getBlock({ blockTag: "latest" })
	io.before?.(k, txs.length - k, latest)
	const base = latest.baseFeePerGas
	if (base === null || base === undefined || base > BASE_FEE_STOP_WEI)
		throw new GuardError("fees", `the latest base fee ${base ?? "unknown"} wei is above ${BASE_FEE_STOP_WEI}; nothing more is sent`)
	await io.l1.call({ account: io.account.address, to: tx.to, data: tx.data, gas: tx.gas, blockNumber: latest.number }).catch((e) => {
		throw new GuardError(
			"simulate",
			`${tx.step} would revert at block ${latest.number}: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`,
		)
	})
	await reconcile(io)
	const [nonce, pending] = await Promise.all([
		io.l1.getTransactionCount({ address: io.account.address, blockTag: "latest" }),
		io.l1.getTransactionCount({ address: io.account.address, blockTag: "pending" }),
	])
	if (pending !== nonce)
		throw new GuardError("gas", `the sender has ${pending - nonce} transaction(s) in flight (nonce ${nonce}, pending ${pending})`)
	const balance = await io.l1.getBalance({ address: io.account.address, blockTag: "latest" })
	withLedger(io, (_fd, rows) => assertSpend({ rows, balance, remainingCeiling: remainingCeiling(txs, k) }))
	return nonce
}

/** How long a run's ledger lock may go unrenewed before another host's run takes it; a dead holder's on this host goes at once. */
const LEDGER_LOCK_STALE_MS = 120_000
/** Long enough to retry once a dead holder's lock is reclaimed: the reclaim itself returns without the lock. */
const LEDGER_LOCK_WAIT_MS = 1_000

/**
 * Sends `txs` in order, each after its checks, and returns their receipts, holding `<ledger>.lock` throughout so two
 * runs never both pass the cap on the same spend. A reverted transaction keeps its receipt row and ends the run.
 * @throws GuardError `ledger` while another run holds the lock; `fees`, `gas`, `ledger`, `simulate`, `spend` or the
 * caller's own, before the transaction it names is signed; Error for a revert, naming its hash
 */
export async function sendAll(io: SendIo, txs: readonly KeyedTx[]): Promise<TransactionReceipt[]> {
	const held = await withFileLock(`${io.ledger}.lock`, { staleMs: LEDGER_LOCK_STALE_MS, waitMs: LEDGER_LOCK_WAIT_MS }, () =>
		sendLocked(io, txs),
	)
	if (!held) throw new GuardError("ledger", `another run holds ${io.ledger}.lock; rerun once it ends`)
	return held.value
}

async function sendLocked(io: SendIo, txs: readonly KeyedTx[]): Promise<TransactionReceipt[]> {
	const receipts: TransactionReceipt[] = []
	for (const [k, tx] of txs.entries()) {
		const nonce = await preflight(io, txs, k)
		const signed = await io.account.signTransaction({
			type: "eip1559",
			chainId: io.chainId,
			nonce,
			to: tx.to,
			data: tx.data,
			gas: tx.gas,
			value: 0n,
			maxFeePerGas: MAX_FEE_WEI,
			maxPriorityFeePerGas: TIP_WEI,
		})
		assertSigned(signed, io, tx, nonce)
		const hash = keccak256(signed)
		const from = await io.l1.getBlockNumber()
		withLedger(io, (fd) => appendRow(fd, row(io, tx.step, "reserve", hash, tx.gas * MAX_FEE_WEI)))
		io.log(`${tx.step}: reserved ${hash} (nonce ${nonce}, gas ${tx.gas})`)
		const answered = await io.broadcast(signed)
		if (answered.toLowerCase() !== hash.toLowerCase()) throw new Error(`the send endpoint answered ${answered} for ${hash}`)
		const receipt = await mined(io, hash, from)
		withLedger(io, (fd) => appendRow(fd, row(io, tx.step, "receipt", hash, receipt.gasUsed * receipt.effectiveGasPrice)))
		if (receipt.status !== "success") throw new Error(`${tx.step} reverted in ${hash} (block ${receipt.blockNumber})`)
		io.log(`${tx.step}: mined ${hash} in block ${receipt.blockNumber}, gas ${receipt.gasUsed}`)
		await confirmed(io, receipt.blockNumber)
		receipts.push(receipt)
	}
	return receipts
}
