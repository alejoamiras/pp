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
		expect(await withFileLock(lock, { staleMs: 60_000, waitMs: 300 }, () => 1)).toBeUndefined()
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
	const o = { staleMs: 60_000, waitMs: 5_000 }
	let inside = 0
	let most = 0
	const hold = async () => {
		most = Math.max(most, ++inside)
		await Bun.sleep(200)
		inside--
		return true
	}
	const others: Promise<{ value: boolean } | undefined>[] = []
	// R judges the dead holder's lock abandoned. Before R moves it, another reclaimer removes it and A
	// starts; C starts once R has tried the move. With A's lock under the name, R would move A's live
	// lock aside, C would take the name, R's put-back would fail and R would remove A's lock.
	const racing: LockFs = {
		...hostLockFs,
		inspect: (path) => {
			const seen = hostLockFs.inspect(path)
			if (path === lock && others.length === 0) {
				unlinkSync(lock)
				others.push(withFileLock(lock, o, hold))
			}
			return seen
		},
		rename: (from, to) => {
			try {
				renameSync(from, to)
			} finally {
				if (others.length === 1) others.push(withFileLock(lock, o, hold))
			}
		},
	}
	const first = await withFileLock(lock, o, hold, racing)
	const results = [first, ...(await Promise.all(others))]
	expect(others).toHaveLength(2)
	expect(results.map((r) => r?.value)).toEqual([true, true, true])
	expect(most).toBe(1)
}, 15_000)
