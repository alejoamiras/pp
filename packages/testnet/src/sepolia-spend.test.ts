import { chmodSync, linkSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import {
	appendRow,
	assertSpend,
	DEPLOYER_FLOOR_WEI,
	HeldLedger,
	initLedger,
	LEDGER_HEADER,
	type LedgerRow,
	openLedger,
	PROGRAM_CAP_WEI,
	parseLedger,
	programSpend,
} from "./sepolia-spend"
import { scratchHome } from "./test-support"

/** Runs once inside the next fsync, between a row's write and the ledger's check after it. */
const onSync = vi.hoisted(() => ({ hook: undefined as (() => void) | undefined }))
vi.mock("node:fs", async (original) => {
	const fs = await original<typeof import("node:fs")>()
	const fsyncSync: typeof fs.fsyncSync = (fd) => {
		const hook = onSync.hook
		onSync.hook = undefined
		hook?.()
		fs.fsyncSync(fd)
	}
	return { ...fs, default: { ...fs, fsyncSync }, fsyncSync }
})

const tx = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as const
const row = (kind: LedgerRow["kind"], n: number, wei: bigint): LedgerRow => ({
	utc: "2026-12-20T14:00:00Z",
	run: "n3",
	step: `s${n}`,
	kind,
	tx: tx(n),
	wei,
})
const text = (rows: LedgerRow[]) =>
	[LEDGER_HEADER, ...rows.map((r) => [r.utc, r.run, r.step, r.kind, r.tx, r.wei].join("\t")), ""].join("\n")

describe("the spend ledger", () => {
	it("counts receipts, and a reserve without one at its maximum", () => {
		const rows = parseLedger(text([row("reserve", 1, 100n), row("receipt", 1, 60n), row("reserve", 2, 50n)]), "l")
		expect(programSpend(rows)).toEqual({ spent: 110n, unreconciled: 50n, open: [tx(2)] })
	})

	it("refuses a ledger that is not one", () => {
		expect(() => parseLedger("x\n", "l")).toThrow(/ledger header/)
		expect(() => parseLedger(text([row("reserve", 1, 1n)]).slice(0, -1), "l")).toThrow(/does not end with a newline/)
		expect(() => parseLedger(text([row("receipt", 1, 1n)]), "l")).toThrow(/which no earlier row reserves/)
		expect(() => parseLedger(text([row("reserve", 1, 1n), row("reserve", 1, 1n)]), "l")).toThrow(/a second time/)
		expect(() => parseLedger(text([row("reserve", 1, 1n), row("receipt", 1, 1n), row("receipt", 1, 1n)]), "l")).toThrow(
			/second receipt/,
		)
		expect(() => parseLedger(`${LEDGER_HEADER}\nx\ty\n`, "l")).toThrow(/line 2 does not have 6/)
		expect(() => parseLedger(text([{ ...row("reserve", 1, 1n), wei: -1n }]), "l")).toThrow(/malformed/)
	})

	it("is held through one descriptor that refuses rows it had read going away", () => {
		const path = join(scratchHome(), "sepolia-spend.tsv")
		initLedger(path)
		const held = HeldLedger.open(path)
		held.append(row("reserve", 1, 5n))
		expect(held.rows().map((r) => r.kind)).toEqual(["reserve"])
		writeFileSync(path, text([]))
		expect(() => held.rows()).toThrow(/changed under the run/)
		held.close()
	})

	it("refuses, before writing a byte, a row that would make the ledger unreadable, such as a second reserve of a hash", () => {
		const path = join(scratchHome(), "sepolia-spend.tsv")
		initLedger(path)
		const held = HeldLedger.open(path)
		held.append(row("reserve", 1, 5n))
		const before = readFileSync(path)
		expect(() => held.append(row("reserve", 1, 5n))).toThrow(/reserves .* a second time/)
		expect(readFileSync(path).equals(before), "the file is byte-identical").toBe(true)
		expect(held.rows().map((r) => r.kind)).toEqual(["reserve"])
		held.close()
	})

	it("refuses a ledger that a save renamed over the held one, keeping the same rows", () => {
		const path = join(scratchHome(), "sepolia-spend.tsv")
		initLedger(path)
		const held = HeldLedger.open(path)
		held.append(row("reserve", 1, 5n))
		const copy = `${path}.save`
		writeFileSync(copy, readFileSync(path), { mode: 0o600 })
		renameSync(copy, path)
		expect(() => held.rows()).toThrow(/replaced under the run/)
		expect(() => held.append(row("receipt", 1, 4n))).toThrow(/replaced under the run/)
		expect(openLedger(path).rows.map((r) => r.kind)).toEqual(["reserve"])
		held.close()
	})

	it("refuses a row whose file a save replaced while it was written, so no broadcast follows it", () => {
		const path = join(scratchHome(), "sepolia-spend.tsv")
		initLedger(path)
		const held = HeldLedger.open(path)
		onSync.hook = () => {
			writeFileSync(`${path}.save`, text([]), { mode: 0o600 })
			renameSync(`${path}.save`, path)
		}
		expect(() => held.append(row("reserve", 1, 5n))).toThrow(/replaced under the run/)
		expect(openLedger(path).rows).toEqual([])
		held.close()
	})

	it("holds the cap and the floor before each send", () => {
		const rows = [row("reserve", 1, 10n ** 17n)]
		const balance = DEPLOYER_FLOOR_WEI + 10n ** 17n + 10n ** 16n
		expect(() => assertSpend({ rows, balance, remainingCeiling: 10n ** 16n })).not.toThrow()
		expect(() => assertSpend({ rows, balance, remainingCeiling: 10n ** 16n + 1n })).toThrow(/under the floor/)
		expect(() => assertSpend({ rows: [row("reserve", 1, PROGRAM_CAP_WEI)], balance: 10n ** 20n, remainingCeiling: 1n })).toThrow(
			/passes the cap/,
		)
	})

	it("is created once, opened only as this user's private regular file, and appended to", () => {
		const dir = scratchHome()
		const path = join(dir, "sepolia-spend.tsv")
		expect(() => openLedger(path)).toThrow(/a missing ledger is a refusal/)
		initLedger(path)
		expect(() => initLedger(path)).toThrow(/never overwritten/)
		const { fd, rows } = openLedger(path)
		expect(rows).toEqual([])
		appendRow(fd, row("reserve", 1, 5n))
		expect(readFileSync(path, "utf8")).toBe(text([row("reserve", 1, 5n)]))
		chmodSync(path, 0o620)
		expect(() => openLedger(path)).toThrow(/writable by group or others/)
		chmodSync(path, 0o600)
		const link = join(dir, "link.tsv")
		symlinkSync(path, link)
		expect(() => openLedger(link)).toThrow(/cannot be opened \(ELOOP\)/)
		linkSync(path, join(dir, "hard.tsv"))
		expect(() => openLedger(path)).toThrow(/2 hard links/)
		writeFileSync(join(dir, "bad.tsv"), "utc\n", { mode: 0o600 })
		expect(() => openLedger(join(dir, "bad.tsv"))).toThrow(/ledger header/)
	})
})
