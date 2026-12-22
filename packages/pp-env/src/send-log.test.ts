import { afterAll, afterEach, describe, expect, it, mock, spyOn } from "bun:test"
import * as fs from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { journalTo } from "./send-log.ts"

// Taken before any spy; each spy below is restored when its call returns, and after each test.
const real = { openSync: fs.openSync, writeSync: fs.writeSync, fsyncSync: fs.fsyncSync, closeSync: fs.closeSync }
afterEach(() => mock.restore())
const parent = join(homedir(), ".cache/pp/pp-env")
fs.mkdirSync(parent, { recursive: true })
const dir = fs.mkdtempSync(join(parent, "send-log-test-"))
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))
const entry = { at: "2026-12-22T00:00:00.000Z", hash: "0x01", nonce: 3, endpoint: "send", event: "attempt 1: sending" } as const
const records = (path: string) => fs.readFileSync(path, "utf8").split("\n").filter(Boolean)

/**
 * The write, sync and close calls `run` makes, each with the path its fd was opened on, and what it threw. A sync
 * of a path `failSync` names throws; with `halfWrite`, the first write takes half of what it is given, and
 * `between` runs right after it.
 */
function fsCalls(run: () => void, o: { failSync?: (path: string) => boolean; halfWrite?: boolean; between?: () => void } = {}) {
	const calls: string[] = []
	const paths = new Map<number, string>()
	let halved = !o.halfWrite
	spyOn(fs, "openSync").mockImplementation((p, flags, mode) => {
		const fd = real.openSync(p, flags, mode)
		paths.set(fd, String(p))
		return fd
	})
	const write = real.writeSync as (fd: number, buf: Uint8Array, offset: number, length: number) => number
	spyOn(fs, "writeSync").mockImplementation(((fd: number, buf: Uint8Array, offset?: number, length?: number) => {
		calls.push(`write ${paths.get(fd)}`)
		const from = offset ?? 0
		const all = length ?? buf.length - from
		const first = !halved
		halved = true
		const n = write(fd, buf, from, first ? Math.ceil(all / 2) : all)
		if (first) o.between?.()
		return n
	}) as typeof fs.writeSync)
	spyOn(fs, "fsyncSync").mockImplementation((fd) => {
		const path = String(paths.get(fd))
		calls.push(`fsync ${path}`)
		if (o.failSync?.(path)) throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" })
		real.fsyncSync(fd)
	})
	spyOn(fs, "closeSync").mockImplementation((fd) => {
		calls.push(`close ${paths.get(fd)}`)
		real.closeSync(fd)
	})
	try {
		run()
		return { calls }
	} catch (thrown) {
		return { calls, thrown }
	} finally {
		mock.restore()
	}
}

describe("journalTo", () => {
	it("writes each line whole, syncs it and the file's entry in its folder, before it returns", () => {
		const path = join(dir, "send-path.jsonl")
		const journal = journalTo(path)
		const line = [`write ${path}`, `fsync ${path}`, `close ${path}`, `fsync ${dir}`, `close ${dir}`]
		const admitted = { ...entry, event: "attempt 1: admitted" }
		expect(fsCalls(() => journal(entry))).toEqual({ calls: line })
		expect(fsCalls(() => journal(admitted))).toEqual({ calls: line })
		expect(fs.readFileSync(path, "utf8")).toBe(`\n${JSON.stringify(entry)}\n\n${JSON.stringify(admitted)}\n`)
		expect(fs.statSync(path).mode & 0o777).toBe(0o600)
	})

	it("throws when a line's sync fails, as when its write does, closing the file and syncing no folder", () => {
		const path = join(dir, "failing.jsonl")
		const { calls, thrown } = fsCalls(() => journalTo(path)(entry), { failSync: (p) => p === path })
		expect(String(thrown)).toContain("EIO")
		expect(calls).toEqual([`write ${path}`, `fsync ${path}`, `close ${path}`])
		const unwritten = join(dir, "unwritten.jsonl")
		expect(() => journalTo(unwritten)({ ...entry, nonce: 1n as unknown as number })).toThrow("BigInt")
		expect(fs.existsSync(unwritten)).toBe(false)
	})

	it("syncs the folder again on the next line after its sync failed on the line that created the file", () => {
		const path = join(dir, "retried.jsonl")
		expect(String(fsCalls(() => journalTo(path)(entry), { failSync: (p) => p === dir }).thrown)).toContain("EIO")
		expect(fsCalls(() => journalTo(path)({ ...entry, event: "attempt 2: sending" }))).toEqual({
			calls: [`write ${path}`, `fsync ${path}`, `close ${path}`, `fsync ${dir}`, `close ${dir}`],
		})
	})

	it("throws on a short write and writes no more, so another writer's line and the next stand on their own", () => {
		const path = join(dir, "short.jsonl")
		const other = { ...entry, event: "attempt 1: sending, another writer" }
		const retry = { ...entry, event: "attempt 2: sending" }
		const short = fsCalls(() => journalTo(path)(entry), { halfWrite: true, between: () => journalTo(path)(other) })
		expect(String(short.thrown)).toContain(`the send log ${path} took`)
		journalTo(path)(retry)
		const [torn, ...rest] = records(path)
		expect(() => JSON.parse(torn ?? "")).toThrow()
		expect(rest.map((l) => (JSON.parse(l) as { event: string }).event)).toEqual([other.event, retry.event])
	})
})
