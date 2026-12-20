/**
 * The program's Sepolia spend ledger: a TSV that only keyed sends append to, one `reserve` row signed before each
 * broadcast and one `receipt` row once it mines. Nothing rewrites or truncates it, and a missing or malformed ledger
 * refuses the run rather than reading as zero spend.
 */
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, writeSync } from "node:fs"
import { type Hash, isHash } from "viem"
import { GuardError } from "./errors"

export const LEDGER_HEADER = "utc\trun\tstep\tkind\ttx\twei"

export type LedgerKind = "reserve" | "receipt"
export type LedgerRow = { utc: string; run: string; step: string; kind: LedgerKind; tx: Hash; wei: bigint }

/** The program cap and the deployer's floor, in wei. */
export const PROGRAM_CAP_WEI = 800_000_000_000_000_000n
export const DEPLOYER_FLOOR_WEI = 1_000_000_000_000_000_000n

const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/
const WORD = /^[a-z0-9][a-z0-9._-]{0,63}$/
const WEI = /^(0|[1-9][0-9]{0,30})$/

/** One row's fields, each checked; the kind's order against earlier rows is {@link parseLedger}'s. */
function parseRow(line: string, at: string): LedgerRow {
	const f = line.split("\t")
	if (f.length !== 6) throw new GuardError("ledger", `${at} does not have 6 tab-separated fields`)
	const [utc, run, step, kind, tx, wei] = f as [string, string, string, string, string, string]
	if (!UTC.test(utc) || !WORD.test(run) || !WORD.test(step) || !isHash(tx) || !WEI.test(wei))
		throw new GuardError("ledger", `${at} has a malformed field`)
	if (kind !== "reserve" && kind !== "receipt") throw new GuardError("ledger", `${at} has kind ${kind}, not reserve or receipt`)
	return { utc, run, step, kind, tx: tx as Hash, wei: BigInt(wei) }
}

/**
 * Every row of `text`, after the header; each `receipt` follows the `reserve` of its tx, and a tx is reserved once.
 * @throws GuardError `ledger` naming the line
 */
export function parseLedger(text: string, path: string): LedgerRow[] {
	if (!text.endsWith("\n")) throw new GuardError("ledger", `${path} does not end with a newline: its last row may be cut off`)
	const lines = text.slice(0, -1).split("\n")
	if (lines[0] !== LEDGER_HEADER) throw new GuardError("ledger", `${path} does not start with the ledger header`)
	const seen = { reserve: new Set<string>(), receipt: new Set<string>() }
	return lines.slice(1).map((line, i) => {
		const at = `${path} line ${i + 2}`
		const r = parseRow(line, at)
		const key = r.tx.toLowerCase()
		if (seen[r.kind].has(key))
			throw new GuardError(
				"ledger",
				`${at} ${r.kind === "reserve" ? `reserves ${r.tx} a second time` : `records a second receipt for ${r.tx}`}`,
			)
		if (r.kind === "receipt" && !seen.reserve.has(key))
			throw new GuardError("ledger", `${at} records a receipt for ${r.tx}, which no earlier row reserves`)
		seen[r.kind].add(key)
		return r
	})
}

/**
 * `spent`: every receipt plus every reserve with no receipt, an unreconciled send counting at its maximum.
 * `unreconciled`: the reserves alone with no receipt.
 */
export function programSpend(rows: readonly LedgerRow[]): { spent: bigint; unreconciled: bigint; open: Hash[] } {
	const received = new Set(rows.filter((r) => r.kind === "receipt").map((r) => r.tx.toLowerCase()))
	let spent = 0n
	let unreconciled = 0n
	const open: Hash[] = []
	for (const r of rows) {
		if (r.kind === "receipt") spent += r.wei
		else if (!received.has(r.tx.toLowerCase())) {
			spent += r.wei
			unreconciled += r.wei
			open.push(r.tx)
		}
	}
	return { spent, unreconciled, open }
}

export type SpendCheck = { rows: readonly LedgerRow[]; balance: bigint; remainingCeiling: bigint }

/**
 * The cap (program spend + this run's remaining ceiling ≤ 0.8 ETH) and the floor (balance − unreconciled − remaining
 * ceiling ≥ 1.0 ETH), checked before every send. `remainingCeiling` is gasLimit × maxFee of this send and every later
 * one in the run.
 * @throws GuardError `spend`
 */
export function assertSpend(c: SpendCheck): void {
	const { spent, unreconciled } = programSpend(c.rows)
	if (spent + c.remainingCeiling > PROGRAM_CAP_WEI)
		throw new GuardError(
			"spend",
			`program spend ${spent} wei plus this run's remaining ceiling ${c.remainingCeiling} wei passes the cap ${PROGRAM_CAP_WEI} wei`,
		)
	if (c.balance - unreconciled - c.remainingCeiling < DEPLOYER_FLOOR_WEI)
		throw new GuardError(
			"spend",
			`balance ${c.balance} wei less ${unreconciled} unreconciled and ${c.remainingCeiling} remaining falls under the floor ${DEPLOYER_FLOOR_WEI} wei`,
		)
}

/**
 * Opens the ledger for appending without following a link: an existing regular file this user owns with no group
 * or other write bit, and one link. Returns it with its rows, read through the same descriptor.
 * @throws GuardError `ledger` for a missing, foreign, linked or malformed ledger
 */
export function openLedger(path: string, uid: number = process.getuid?.() ?? -1): { fd: number; rows: LedgerRow[] } {
	let fd: number
	try {
		fd = openSync(path, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW)
	} catch (e) {
		throw new GuardError(
			"ledger",
			`${path} cannot be opened (${(e as NodeJS.ErrnoException).code ?? "error"}); a missing ledger is a refusal`,
		)
	}
	try {
		const st = fstatSync(fd)
		if (!st.isFile()) throw new GuardError("ledger", `${path} is not a regular file`)
		if (st.uid !== uid) throw new GuardError("ledger", `${path} belongs to uid ${st.uid}, not this user`)
		if ((st.mode & 0o022) !== 0) throw new GuardError("ledger", `${path} is writable by group or others`)
		if (st.nlink !== 1) throw new GuardError("ledger", `${path} has ${st.nlink} hard links`)
		return { fd, rows: parseLedger(readAll(fd), path) }
	} catch (e) {
		closeSync(fd)
		throw e
	}
}

/** The whole file through `fd`, from byte 0 whatever the descriptor's offset. */
function readAll(fd: number): string {
	const buf = Buffer.alloc(fstatSync(fd).size)
	for (let at = 0; at < buf.length; ) {
		const n = readSync(fd, buf, at, buf.length - at, at)
		if (n === 0) throw new GuardError("ledger", "the ledger shrank while it was read")
		at += n
	}
	return buf.toString("utf8")
}

const lineOf = (row: LedgerRow) => `${[row.utc, row.run, row.step, row.kind, row.tx, row.wei.toString()].join("\t")}\n`

/** Writes all of `text` at the end and syncs it, or throws: a short write never passes for a whole row. */
function appendText(fd: number, text: string): void {
	const buf = Buffer.from(text, "utf8")
	for (let at = 0; at < buf.length; ) at += writeSync(fd, buf, at, buf.length - at)
	fsyncSync(fd)
}

/** Appends one row, whole, and syncs it. */
export function appendRow(fd: number, row: LedgerRow): void {
	appendText(fd, lineOf(row))
}

/**
 * The ledger as one run holds it: one descriptor from open to close, so every check reads and every row lands in the
 * same file, which must still be the one at its path, and each read must extend the last, so nothing rewrites what
 * the run has seen.
 */
export class HeldLedger {
	private seen: string
	private constructor(
		readonly path: string,
		private readonly fd: number,
	) {
		this.seen = readAll(fd)
	}

	/** @throws GuardError `ledger` as {@link openLedger} */
	static open(path: string): HeldLedger {
		const { fd } = openLedger(path)
		return new HeldLedger(path, fd)
	}

	/**
	 * Every row, read again.
	 * @throws GuardError `ledger` when the path no longer names the held file (an editor's save renames a new one over
	 * it) or the file no longer starts with what was read before; the run stops rather than reopen
	 */
	rows(): LedgerRow[] {
		const held = fstatSync(this.fd)
		const atPath = lstatSync(this.path, { throwIfNoEntry: false })
		if (!atPath || atPath.dev !== held.dev || atPath.ino !== held.ino || held.nlink !== 1)
			throw new GuardError("ledger", `${this.path} was replaced under the run: the rows it holds are not the ones read`)
		const text = readAll(this.fd)
		if (!text.startsWith(this.seen)) throw new GuardError("ledger", `${this.path} changed under the run: rows it had read are gone`)
		this.seen = text
		return parseLedger(text, this.path)
	}

	/**
	 * Appends `row` once the ledger with it still parses, then holds the path's check again, so a row the caller acts on
	 * is in the file still at the path. A row the ledger would refuse writes nothing.
	 * @throws GuardError `ledger`, the file unchanged, for a row {@link parseLedger} refuses after the rows it holds
	 */
	append(row: LedgerRow): void {
		this.rows()
		const line = lineOf(row)
		parseLedger(this.seen + line, this.path)
		appendText(this.fd, line)
		this.seen += line
		this.rows()
	}

	close(): void {
		closeSync(this.fd)
	}
}

/**
 * Creates the ledger with its header, refusing an existing file.
 * @throws GuardError `ledger`
 */
export function initLedger(path: string): void {
	let fd: number
	try {
		fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
	} catch (e) {
		throw new GuardError(
			"ledger",
			`${path} cannot be created (${(e as NodeJS.ErrnoException).code ?? "error"}); it is never overwritten`,
		)
	}
	try {
		appendText(fd, `${LEDGER_HEADER}\n`)
	} finally {
		closeSync(fd)
	}
}
