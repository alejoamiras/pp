import { randomBytes } from "node:crypto"
import {
	chmodSync,
	closeSync,
	fstatSync,
	futimesSync,
	linkSync,
	openSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeSync,
} from "node:fs"
import { hostname } from "node:os"

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** One inode at a lock path: what identifies it, its age and its holder's token, read through one descriptor. */
export interface LockFile {
	dev: bigint
	ino: bigint
	mtimeMs: number
	token: string
}

/** The calls that reclaim an abandoned lock file, passed in so a test can stall one where the scheduler won't on demand. */
export interface LockFs {
	inspect(path: string): LockFile
	rename(from: string, to: string): void
	link(existing: string, path: string): void
	unlink(path: string): void
}

export const hostLockFs: LockFs = {
	inspect: (path) => {
		const fd = openSync(path, "r")
		try {
			const { dev, ino, mtimeMs } = fstatSync(fd, { bigint: true })
			return { dev, ino, mtimeMs: Number(mtimeMs), token: readFileSync(fd, "utf8") }
		} finally {
			closeSync(fd)
		}
	},
	rename: (from, to) => renameSync(from, to),
	link: (existing, path) => linkSync(existing, path),
	unlink: (path) => unlinkSync(path),
}

/**
 * Prefix of the tokens this protocol writes on this host. Such a file found while holding the kernel
 * lock has no live holder; another host's (a VM sharing the directory) may not share the kernel lock.
 */
const KERNEL_TOKEN = `k1:${encodeURIComponent(hostname())}:`

interface Db {
	exec(sql: string): void
	close(): void
}

/** Named at runtime, so a dependent typechecked without Bun's or Node's SQLite declarations still compiles. */
const SQLITE = process.versions.bun ? "bun:sqlite" : "node:sqlite"

let opening: Promise<(path: string) => Db> | undefined
function openDb(): Promise<(path: string) => Db> {
	opening ??= (import(SQLITE) as Promise<{ Database?: new (path: string) => Db; DatabaseSync?: new (path: string) => Db }>).then(
		({ Database, DatabaseSync }) => {
			const Open = Database ?? DatabaseSync
			if (Open === undefined) throw new Error(`${SQLITE} exports no database class`)
			return (path: string) => new Open(path)
		},
	)
	return opening
}

/** SQLITE_BUSY, from Node's extended `errcode` or Bun's `errno`. */
function isBusy(err: unknown): boolean {
	const { errcode, errno } = (err ?? {}) as { errcode?: unknown; errno?: unknown }
	const code = typeof errcode === "number" ? errcode : errno
	return typeof code === "number" && (code & 0xff) === 5
}

/** An exclusive transaction that never writes: SQLite's POSIX lock on the file, which the kernel drops when its process dies. */
function takeKernel(db: Db): true | undefined {
	try {
		db.exec("PRAGMA journal_mode = MEMORY")
		db.exec("BEGIN EXCLUSIVE")
		return true
	} catch (err) {
		if (isBusy(err)) return undefined
		throw err
	}
}

function closeKernel(db: Db): void {
	try {
		db.exec("ROLLBACK")
	} catch {}
	try {
		db.close()
	} catch {}
}

const sameInode = (a: { dev: bigint; ino: bigint }, b: { dev: bigint; ino: bigint }) => a.dev === b.dev && a.ino === b.ino

/**
 * Removes an abandoned lock file. Only another protocol's client can replace or renew it meanwhile,
 * so it is moved to a name only this call uses and removed only if it is still the inode judged
 * (which a descriptor held open keeps from being reused) with the same mtime and token; any other
 * goes back, unless an acquirer took the name in that gap.
 */
function reclaim(lock: string, staleMs: number, aside: string, fs: LockFs): void {
	const pin = openSync(lock, "r")
	try {
		const judged = fstatSync(pin, { bigint: true })
		const seen = fs.inspect(lock)
		if (!sameInode(seen, judged)) return
		if (!seen.token.startsWith(KERNEL_TOKEN) && Date.now() - seen.mtimeMs <= staleMs) return
		fs.rename(lock, aside)
		let moved = false
		try {
			const now = fs.inspect(aside)
			moved = sameInode(now, judged) && now.mtimeMs === seen.mtimeMs && now.token === seen.token
		} catch {}
		try {
			if (!moved) fs.link(aside, lock)
		} finally {
			fs.unlink(aside)
		}
	} finally {
		closeSync(pin)
	}
}

/** Unlinks the lock only while it is still the inode `fd` holds open, which no other file can share meanwhile. */
function releaseFile(lock: string, fd: number): void {
	try {
		if (sameInode(statSync(lock, { bigint: true }), fstatSync(fd, { bigint: true }))) unlinkSync(lock)
	} catch {
	} finally {
		closeSync(fd)
	}
}

function takeFile(lock: string, staleMs: number, token: string, fs: LockFs): number | undefined {
	let fd: number
	try {
		fd = openSync(lock, "wx", 0o600)
	} catch {
		try {
			reclaim(lock, staleMs, `${lock}.${token.replaceAll(":", "-")}.reclaim`, fs)
		} catch {}
		return undefined
	}
	try {
		writeSync(fd, token)
	} catch (err) {
		releaseFile(lock, fd)
		throw err
	}
	return fd
}

async function poll<T>(attempt: () => T | undefined, deadline: number): Promise<T | undefined> {
	for (;;) {
		const got = attempt()
		if (got !== undefined || Date.now() >= deadline) return got
		await sleep(100)
	}
}

async function holding<T>(lock: string, fd: number, staleMs: number, fn: () => Promise<T> | T): Promise<T> {
	const heartbeat = setInterval(() => {
		try {
			const now = new Date()
			futimesSync(fd, now, now)
		} catch {}
	}, staleMs / 3)
	heartbeat.unref()
	try {
		return await fn()
	} finally {
		clearInterval(heartbeat)
		releaseFile(lock, fd)
	}
}

/**
 * Runs `fn` holding a kernel lock on `<lock>.db`, and under it the O_EXCL file `lock` that older
 * clients take. The kernel lock is held while its process lives, stalled or not, and freed when it
 * dies, so no client of this protocol ever reclaims from another. The file is renewed through its own
 * descriptor every `staleMs / 3` and removed only while it is still the holder's; one this protocol
 * left on this host is reclaimed at once, any other once its mtime is older than `staleMs`.
 *
 * `<lock>.db` is never deleted, and nothing in a holder's process opens it except through this
 * function: closing any other descriptor on it drops the process's POSIX locks on it. For the same
 * reason no lock path may end in `.db`, or be a link to another lock's `.db`.
 *
 * @returns undefined if either lock stayed held for `waitMs`.
 * @throws if `lock` ends in `.db`, or `<lock>.db` cannot be opened or locked for a reason other than another holder.
 */
export async function withFileLock<T>(
	lock: string,
	o: { staleMs: number; waitMs: number },
	fn: () => Promise<T> | T,
	fs: LockFs = hostLockFs,
): Promise<{ value: T } | undefined> {
	if (/\.db$/i.test(lock)) throw new Error(`${lock}: a lock path ending in .db could be another lock's kernel file`)
	const token = `${KERNEL_TOKEN}${process.pid}:${randomBytes(8).toString("hex")}`
	const deadline = Date.now() + o.waitMs
	const db = (await openDb())(`${lock}.db`)
	try {
		try {
			chmodSync(`${lock}.db`, 0o600)
		} catch {}
		db.exec("PRAGMA busy_timeout = 0")
		if (!(await poll(() => takeKernel(db), deadline))) return undefined
		const fd = await poll(() => takeFile(lock, o.staleMs, token, fs), deadline)
		if (fd === undefined) return undefined
		return { value: await holding(lock, fd, o.staleMs, fn) }
	} finally {
		closeKernel(db)
	}
}
