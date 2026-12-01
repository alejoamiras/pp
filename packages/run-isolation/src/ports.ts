// Port claims in the host registry (~/.agents/ports.md), shared with every other agent run on the machine.
// Same row format, lock and window as the bridge sandbox, so either harness picks around the other's ports.
import { randomBytes } from "node:crypto"
import {
	closeSync,
	existsSync,
	fchmodSync,
	mkdirSync,
	openSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs"
import { createServer } from "node:net"
import { homedir } from "node:os"
import { basename, dirname, join, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { withFileLock } from "./lock.ts"

/** Ports below the OS dynamic range are never handed to an outgoing connection between probe and spawn. */
const DEFAULT_EPHEMERAL_FLOOR = 32768
const STATIC_LO = 10_000
const FLOOR_GUARD = 512
const MAX_STATIC_TRIES = 256
/** A lock older than this belonged to a run that died holding it. */
const LOCK_STALE_MS = 15_000
/** Outlasts the stale threshold, so a dead holder's lock is always reclaimed before a caller gives up. */
const LOCK_WAIT_MS = LOCK_STALE_MS + 5_000
/** The registry lock the run-isolation templates take instead of `<registry>.lock`, in the registry's directory. */
const TEMPLATE_LOCK = "ports.lock"

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..")

export function registryPath(): string {
	return process.env.PP_PORTS_REGISTRY ?? join(homedir(), ".agents", "ports.md")
}

function ephemeralFloor(): number {
	try {
		const lo = Number.parseInt(readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8").trim().split(/\s+/)[0] ?? "", 10)
		return Number.isFinite(lo) && lo > STATIC_LO + 256 ? lo : DEFAULT_EPHEMERAL_FLOOR
	} catch {
		return DEFAULT_EPHEMERAL_FLOOR
	}
}

function canBind(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const srv = createServer()
		srv.unref()
		srv.once("error", () => resolve(false))
		srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)))
	})
}

const portOf = (line: string): number | undefined => {
	const port = Number.parseInt(line.split("|")[1]?.trim() ?? "", 10)
	return Number.isInteger(port) ? port : undefined
}

/** Only the owner column: a run ID can equal another row's service name. */
const ownedBy = (line: string, runId: string): boolean => portOf(line) !== undefined && line.split("|")[3]?.trim() === runId

/** Every port the registry lists, whoever claimed it. */
export function registeredPorts(): Set<number> {
	const ports = new Set<number>()
	if (!existsSync(registryPath())) return ports
	for (const line of readFileSync(registryPath(), "utf8").split("\n")) {
		const port = portOf(line)
		if (port !== undefined) ports.add(port)
	}
	return ports
}

const REGISTRY_HEADER = [
	"# Ports registry — who is RUNNING what, where (atomic-locked)",
	"| port | service | owner (run) | worktree | pid-hint | claimed |",
	"|---|---|---|---|---|---|",
]

/** The file a registry path names through its symlinks; a dangling link names the file it would create. */
function registryFile(path: string): string {
	let file = path
	for (let hops = 0; hops < 40; hops++) {
		let target: string
		try {
			target = readlinkSync(file)
		} catch {
			return file
		}
		// From the link's real directory: the kernel follows `..` after the directory's own symlinks, not lexically.
		file = resolve(realpathSync(dirname(file)), target)
	}
	throw new Error(`${path}: too many levels of symbolic links`)
}

/**
 * Replaces the registry file by renaming a complete copy over it: the readers take no lock, and a
 * writer that dies mid-write must leave the old rows, not a truncated file. The copy takes the old
 * file's exact mode, umask aside; a new registry starts private.
 */
function replaceRegistry(file: string, text: string): void {
	const mode = existsSync(file) ? statSync(file).mode & 0o7777 : 0o600
	const next = `${file}.${process.pid}-${randomBytes(4).toString("hex")}.tmp`
	const fd = openSync(next, "wx", mode)
	try {
		try {
			fchmodSync(fd, mode)
			writeFileSync(fd, text)
		} finally {
			closeSync(fd)
		}
		renameSync(next, file)
	} catch (err) {
		rmSync(next, { force: true })
		throw err
	}
}

/** Concatenated, never joined: `join` would fold a `..` in the lock path lexically. */
const ownerFile = (lock: string) => `${lock}${sep}owner`

/**
 * Takes the registry lock of the run-isolation templates' clients, which take no other: a directory
 * holding its owner's pid, broken once that pid names no process, or after 2 s without an owner file.
 * The pid is renamed into place, so a crash never leaves an owner file without it; a failed write
 * leaves the directory to that 2 s rule, since by then it may be another client's.
 */
function takeTemplateLock(lock: string): true | undefined {
	try {
		mkdirSync(lock)
	} catch {
		try {
			breakDeadTemplateLock(lock)
		} catch {}
		return undefined
	}
	const owner = ownerFile(lock)
	writeFileSync(`${owner}.${process.pid}.tmp`, String(process.pid))
	renameSync(`${owner}.${process.pid}.tmp`, owner)
	return true
}

function breakDeadTemplateLock(lock: string): void {
	const st = statSync(lock)
	// Every known client takes this lock as a directory; only a registry named `ports`, refused here, would
	// put a live lock file at this path.
	if (st.isFile()) return void rmSync(lock, { force: true })
	let owner: string
	try {
		owner = readFileSync(ownerFile(lock), "utf8").trim()
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT" && Date.now() - st.mtimeMs > 2_000)
			rmSync(lock, { recursive: true, force: true })
		return
	}
	// An owner file without a pid may be a live client's between creating it and writing it.
	if (pidGone(owner)) rmSync(lock, { recursive: true, force: true })
}

async function withTemplateLock(lock: string, fn: () => Promise<void>): Promise<boolean> {
	for (const deadline = Date.now() + LOCK_WAIT_MS; !takeTemplateLock(lock); await sleep(100)) {
		if (Date.now() >= deadline) return false
	}
	try {
		await fn()
	} finally {
		try {
			if (readFileSync(ownerFile(lock), "utf8").trim() === String(process.pid)) rmSync(lock, { recursive: true, force: true })
		} catch {}
	}
	return true
}

/**
 * Rewrites the registry holding `<registry>.lock`, then the templates' `ports.lock` beside it. Every
 * client takes them in that order or takes one alone, so no cycle can form.
 */
async function withRegistry(mutate: (lines: string[]) => string[] | Promise<string[]>, registry = registryPath()): Promise<boolean> {
	// Breaking a template lock removes a plain file at its path, which would be this registry's own lock.
	if (`${basename(registry)}.lock`.toLowerCase() === TEMPLATE_LOCK)
		throw new Error(`${registry}: its lock file would be the templates' ${TEMPLATE_LOCK}`)
	mkdirSync(dirname(registry), { recursive: true })
	// Unnormalized, so the kernel resolves it as it resolves the lock file: path functions, realpath in Bun
	// included, fold a `..` after a symlinked directory lexically.
	const templateLock = `${dirname(registry)}${sep}${TEMPLATE_LOCK}`
	const done = await withFileLock(`${registry}.lock`, { staleMs: LOCK_STALE_MS, waitMs: LOCK_WAIT_MS }, () =>
		withTemplateLock(templateLock, async () => {
			const file = registryFile(registry)
			const current = existsSync(file) ? readFileSync(file, "utf8") : `${REGISTRY_HEADER.join("\n")}\n`
			replaceRegistry(file, (await mutate(current.split("\n"))).join("\n"))
		}),
	)
	return done?.value === true
}

/** `hint` is a pid that names no process. A live pid, or one this user may not signal (EPERM), does not. */
function pidGone(hint: string): boolean {
	if (!/^[1-9]\d{0,8}$/.test(hint)) return false
	try {
		process.kill(Number(hint), 0)
		return false
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "ESRCH"
	}
}

/** The row's pid-hint names no process. */
const holderGone = (line: string): boolean => pidGone(line.split("|")[5]?.trim() ?? "")

/**
 * `body` without the rows a dead listener left on one of `rows`' ports under the same service: its
 * pid-hint names no process and the port binds on 127.0.0.1 now.
 */
async function withoutDeadHolders(body: string[], rows: Record<string, number>): Promise<string[]> {
	const kept: string[] = []
	for (const line of body) {
		const port = portOf(line)
		const service = line.split("|")[2]?.trim() ?? ""
		const ours = port !== undefined && Object.hasOwn(rows, service) && rows[service] === port
		if (!(ours && holderGone(line) && (await canBind(port)))) kept.push(line)
	}
	return kept
}

/** A cell a row can hold and an exact owner match can find again. */
const CELL = /^[^|\s](?:[^|\r\n]*[^|\s])?$/

/** A claim that found one of its ports already listed: pick again. */
export class PortClaimConflict extends Error {
	readonly ports: number[]
	constructor(ports: number[]) {
		super(`ports already claimed in ${registryPath()}: ${ports.join(", ")}`)
		this.ports = ports
	}
}

/** A `sole` claim whose owner already held a row: the check and the write share one lock, so two claims cannot both pass. */
export class OwnerHoldsRows extends Error {
	constructor(runId: string) {
		super(`${runId} already holds rows in ${registryPath()}`)
	}
}

type ClaimOptions = {
	readonly sole?: boolean
	/**
	 * Only for a claimer that is itself the listener on each port it claims. A row on one of those ports
	 * under the same service is dropped when its pid-hint names no process (ESRCH) and the port binds on
	 * 127.0.0.1, both checked under the lock. Without it a dead claimer's row stands: it may reserve a
	 * port for something that has not started yet.
	 */
	readonly reapDeadHolder?: boolean
}

/**
 * Claims every port of `rows` (service → port) under `runId` in one write under the registry lock, so
 * other runs pick around them from the moment they are chosen, not from when something listens. Throws
 * `PortClaimConflict` when the registry already lists one (after `reapDeadHolder`'s drops),
 * `OwnerHoldsRows` when `sole` is set and `runId` already holds a row, and an `Error` when the lock
 * never came free. A claim that throws leaves every row as it was, its drops included.
 */
export async function claimRows(runId: string, rows: Record<string, number>, pidHint: number, opts: ClaimOptions = {}): Promise<void> {
	const entries = Object.entries(rows)
	for (const cell of [runId, ...entries.map(([service]) => service)]) {
		if (!CELL.test(cell))
			throw new Error(`${JSON.stringify(cell)} cannot be a registry cell: no "|", line break, or leading or trailing space`)
	}
	const claimed = new Date().toISOString()
	const wanted = new Set(entries.map(([, port]) => port))
	const sole = opts.sole === true
	let conflicts: number[] = []
	let held = false
	const written = await withRegistry(async (lines) => {
		const listed = lines.filter((l) => l.trim().length > 0)
		const body = opts.reapDeadHolder === true ? await withoutDeadHolders(listed, Object.fromEntries(entries)) : listed
		held = sole && body.some((l) => ownedBy(l, runId))
		conflicts = body.map(portOf).filter((p): p is number => p !== undefined && wanted.has(p))
		if (held || conflicts.length > 0) return lines
		const added = entries.map(([service, port]) => `| ${port} | ${service} | ${runId} | ${REPO_ROOT} | ${pidHint} | ${claimed} |`)
		return [...body, ...added, ""]
	})
	if (!written) throw new Error(`${registryPath()} stayed locked; could not claim ports ${[...wanted].join(", ")} for ${runId}`)
	if (held) throw new OwnerHoldsRows(runId)
	if (conflicts.length > 0) throw new PortClaimConflict(conflicts)
}

/** A loopback port that binds now and is registered under `runId` before anything listens on it. */
export async function claimPort(runId: string, service: string, opts: ClaimOptions = {}): Promise<number> {
	const hi = Math.max(STATIC_LO + 256, ephemeralFloor() - FLOOR_GUARD)
	for (let i = 0; i < MAX_STATIC_TRIES; i++) {
		const candidate = STATIC_LO + Math.floor(Math.random() * (hi - STATIC_LO))
		if (registeredPorts().has(candidate) || !(await canBind(candidate))) continue
		try {
			await claimRows(runId, { [service]: candidate }, process.pid, opts)
			return candidate
		} catch (err) {
			if (!(err instanceof PortClaimConflict)) throw err
		}
	}
	throw new Error(`no free loopback port in [${STATIC_LO}, ${hi}) after ${MAX_STATIC_TRIES} probes`)
}

/**
 * Drops every row whose owner column is `runId`, and no other, from the registry at `registry`; false when
 * the lock never came free.
 */
export function releaseRows(runId: string, registry = registryPath()): Promise<boolean> {
	return withRegistry((lines) => lines.filter((l) => !ownedBy(l, runId)), registry)
}

/** One registry row, named by all three of its port, service and owner cells. */
export interface RowRef {
	port: number
	service: string
	owner: string
}

const isRow = (line: string, r: RowRef): boolean => {
	const cells = line.split("|").map((c) => c.trim())
	return portOf(line) === r.port && cells[2] === r.service && cells[3] === r.owner
}

/**
 * Drops exactly the rows `refs` names from the registry at `registry`, and no other, under the same lock
 * as a claim; false when the lock never came free.
 */
export function releaseNamed(refs: readonly RowRef[], registry = registryPath()): Promise<boolean> {
	if (refs.length === 0) return Promise.resolve(true)
	return withRegistry((lines) => lines.filter((l) => !refs.some((r) => isRow(l, r))), registry)
}

/** Drops every row `runId` owns; throws if a live holder kept the registry locked throughout. */
export async function releasePorts(runId: string): Promise<void> {
	if (await releaseRows(runId)) return
	throw new Error(`${registryPath()} stayed locked; the rows owned by ${runId} are still there`)
}

/** The run whose row lists `port`, if any. */
export function portOwner(port: number): string | undefined {
	if (!existsSync(registryPath())) return undefined
	const row = readFileSync(registryPath(), "utf8")
		.split("\n")
		.find((l) => portOf(l) === port)
	return row?.split("|")[3]?.trim()
}

/** Every port listed under `runId`, in registry order. */
export function portsOwnedBy(runId: string): number[] {
	if (!existsSync(registryPath())) return []
	return readFileSync(registryPath(), "utf8")
		.split("\n")
		.flatMap((l) => (ownedBy(l, runId) ? (portOf(l) ?? []) : []))
}

export function rowsOwnedBy(runId: string): number {
	return portsOwnedBy(runId).length
}
