import { afterAll, expect, test } from "bun:test"
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs"
import { homedir, hostname } from "node:os"
import { join } from "node:path"
import { hostLockFs, type LockFs, withFileLock } from "./lock.ts"

const parent = join(homedir(), ".cache/pp/run-isolation")
mkdirSync(parent, { recursive: true })
const dir = mkdtempSync(join(parent, "lock-test-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const ageBy = (path: string, ms: number) => {
	const at = (Date.now() - ms) / 1000
	utimesSync(path, at, at)
	return at * 1000
}

test("holders never overlap, and a held lock times out", async () => {
	const lock = join(dir, "a.lock")
	let inside = 0
	let overlapped = false
	const hold = () =>
		withFileLock(lock, { staleMs: 60_000, waitMs: 5_000 }, async () => {
			overlapped ||= ++inside > 1
			await Bun.sleep(150)
			inside--
		})
	const results = await Promise.all([hold(), hold(), hold()])
	expect(overlapped).toBe(false)
	expect(results.every((r) => r !== undefined)).toBe(true)
	writeFileSync(lock, "")
	expect(await withFileLock(lock, { staleMs: 60_000, waitMs: 300 }, () => 1)).toBeUndefined()
	// A holder on another host need not share this host's kernel lock, so its file waits out staleMs too.
	writeFileSync(lock, `k1:${encodeURIComponent(`${hostname()}-vm`)}:1:00`)
	expect(await withFileLock(lock, { staleMs: 60_000, waitMs: 300 }, () => 1)).toBeUndefined()
})

test("a live holder that outlasts staleMs keeps its lock, and its file stays fresh for older clients", async () => {
	const lock = join(dir, "c.lock")
	const o = { staleMs: 300, waitMs: 5_000 }
	let inside = 0
	let overlapped = false
	let oldest = 0
	const hold = (ms: number) =>
		withFileLock(lock, o, async () => {
			overlapped ||= ++inside > 1
			for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50))
				oldest = Math.max(oldest, Date.now() - statSync(lock).mtimeMs)
			inside--
		})
	await Promise.all([hold(1_000), Bun.sleep(50).then(() => hold(10))])
	expect(overlapped).toBe(false)
	expect(oldest).toBeLessThan(o.staleMs)
})

test("a holder never renews or removes a lock file it did not create, even one carrying its token", async () => {
	const lock = join(dir, "d.lock")
	let old = 0
	await withFileLock(lock, { staleMs: 300, waitMs: 1_000 }, async () => {
		// What a holder stalled between checking its file and acting on it finds: its token, in another's file.
		const token = readFileSync(lock, "utf8")
		unlinkSync(lock)
		writeFileSync(lock, token)
		old = ageBy(lock, 60_000)
		await Bun.sleep(400)
	})
	expect(statSync(lock).mtimeMs).toBe(old)
})

test("a holder SIGKILLed under Node frees the lock for a Bun waiter at once", async () => {
	const lock = join(dir, "e.lock")
	const held = join(dir, "e.held")
	const holder = Bun.spawn(
		[
			"node",
			"--input-type=module",
			"-e",
			`import { writeFileSync } from "node:fs"
			import { withFileLock } from ${JSON.stringify(join(import.meta.dir, "lock.ts"))}
			await withFileLock(${JSON.stringify(lock)}, { staleMs: 60_000, waitMs: 5_000 }, async () => {
				writeFileSync(${JSON.stringify(held)}, "")
				await new Promise((r) => setTimeout(r, 60_000))
			})`,
		],
		{ stdout: "inherit", stderr: "inherit" },
	)
	try {
		for (const end = Date.now() + 10_000; !existsSync(held) && Date.now() < end; ) await Bun.sleep(20)
		expect(existsSync(held)).toBe(true)
		const token = readFileSync(lock, "utf8")
		// With the holder's file gone, only the kernel lock keeps a waiter out.
		unlinkSync(lock)
		expect(await withFileLock(lock, { staleMs: 60_000, waitMs: 300 }, () => 1)).toBeUndefined()
		writeFileSync(lock, token)
	} finally {
		holder.kill("SIGKILL")
		await holder.exited
	}
	const start = Date.now()
	expect(await withFileLock(lock, { staleMs: 60_000, waitMs: 5_000 }, () => 2)).toEqual({ value: 2 })
	expect(Date.now() - start).toBeLessThan(2_000)
}, 20_000)

test("a reclaimer that cannot inspect the file it moved aside puts it back", async () => {
	const lock = join(dir, "f.lock")
	writeFileSync(lock, "a holder")
	ageBy(lock, 120_000)
	const blind: LockFs = {
		...hostLockFs,
		inspect: (path) => {
			if (path !== lock) throw new Error("EIO")
			return hostLockFs.inspect(path)
		},
	}
	expect(await withFileLock(lock, { staleMs: 60_000, waitMs: 300 }, () => 1, blind)).toBeUndefined()
	expect(readFileSync(lock, "utf8")).toBe("a holder")
})

test("a reclaimer puts back a stale file its holder renews before the move", async () => {
	const lock = join(dir, "h.lock")
	writeFileSync(lock, "a stalled holder")
	ageBy(lock, 120_000)
	const renewing: LockFs = {
		...hostLockFs,
		inspect: (path) => {
			const seen = hostLockFs.inspect(path)
			if (path === lock) ageBy(lock, 0)
			return seen
		},
	}
	expect(await withFileLock(lock, { staleMs: 60_000, waitMs: 300 }, () => 1, renewing)).toBeUndefined()
	expect(readFileSync(lock, "utf8")).toBe("a stalled holder")
})

test("a lock older than staleMs is reclaimed", async () => {
	const lock = join(dir, "b.lock")
	writeFileSync(lock, "")
	ageBy(lock, 120_000)
	expect(await withFileLock(lock, { staleMs: 60_000, waitMs: 1_000 }, () => 7)).toEqual({ value: 7 })
})

test("a caller that takes the name while a reclaimer has another's lock aside never makes two holders", async () => {
	const lock = join(dir, "g.lock")
	writeFileSync(lock, "a dead holder")
	ageBy(lock, 120_000)
	const mark = (who: string, what: string) => join(dir, `g.${who}.${what}`)
	// Each holder notes when it enters and leaves, and a clash if another holder is inside then.
	const enter = (me: string) => {
		writeFileSync(mark(me, "in"), "")
		if (["r", "a", "c"].some((o) => o !== me && existsSync(mark(o, "in")) && !existsSync(mark(o, "out"))))
			writeFileSync(mark(me, "clash"), "")
	}
	const holder = (me: string) =>
		Bun.spawn(
			[
				"bun",
				"-e",
				`import { existsSync, writeFileSync } from "node:fs"
				import { withFileLock } from ${JSON.stringify(join(import.meta.dir, "lock.ts"))}
				const mark = (who, what) => ${JSON.stringify(join(dir, "g."))} + who + "." + what
				const done = await withFileLock(${JSON.stringify(lock)}, { staleMs: 60_000, waitMs: 15_000 }, async () => {
					writeFileSync(mark("${me}", "in"), "")
					if (["r", "a", "c"].some((o) => o !== "${me}" && existsSync(mark(o, "in")) && !existsSync(mark(o, "out")))) writeFileSync(mark("${me}", "clash"), "")
					await Bun.sleep(1_000)
					writeFileSync(mark("${me}", "out"), "")
				})
				process.exit(done ? 0 : 1)`,
			],
			{ stdout: "inherit", stderr: "inherit" },
		)
	// Gives a started holder the time to take the lock if nothing but the file keeps it out.
	const settle = (me: string) => {
		for (const end = Date.now() + 1_000; !existsSync(mark(me, "in")) && Date.now() < end; ) Bun.sleepSync(10)
	}
	const started: ReturnType<typeof holder>[] = []
	// R judges the dead holder's lock abandoned. Before R moves it, another reclaimer removes it and A
	// starts; C starts once R has tried the move. A lock file alone lets A take the name in the first
	// gap and C in the second: R moves A's live lock aside, cannot put it back, and removes it.
	const racing: LockFs = {
		...hostLockFs,
		inspect: (path) => {
			const seen = hostLockFs.inspect(path)
			if (path === lock && started.length === 0) {
				unlinkSync(lock)
				started.push(holder("a"))
				settle("a")
			}
			return seen
		},
		rename: (from, to) => {
			try {
				renameSync(from, to)
			} finally {
				if (started.length === 1) {
					started.push(holder("c"))
					settle("c")
				}
			}
		},
	}
	try {
		const r = await withFileLock(
			lock,
			{ staleMs: 60_000, waitMs: 15_000 },
			async () => {
				enter("r")
				await Bun.sleep(200)
				writeFileSync(mark("r", "out"), "")
			},
			racing,
		)
		expect(r).toBeDefined()
		expect(await Promise.all(started.map((p) => p.exited))).toEqual([0, 0])
		expect(["r", "a", "c"].filter((who) => existsSync(mark(who, "clash")))).toEqual([])
	} finally {
		for (const p of started) p.kill("SIGKILL")
	}
}, 30_000)
