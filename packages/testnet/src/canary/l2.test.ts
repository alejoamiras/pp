import { readFileSync } from "node:fs"
import type { Hex } from "viem"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { SnapshotError } from "@pp/label-paths"
import { CanaryReport } from "../report"
import { scratchHome } from "../test-support"

const { sendAndWait, activePath } = vi.hoisted(() => ({ sendAndWait: vi.fn(), activePath: vi.fn() }))
vi.mock("@pp/bridge-core/account", async (actual) => ({ ...(await actual<typeof import("@pp/bridge-core/account")>()), sendAndWait }))
vi.mock("../checked-transfer", async (actual) => ({ ...(await actual<typeof import("../checked-transfer")>()), activePath }))

const { sendProven, until, waitApproved } = await import("./l2")
const { MAX_FAULTS } = await import("./poll")

const h = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex

describe("an L2 send in the report", () => {
	it("records its hash and proving time before the broadcast, and its timings and outcome after", async () => {
		const report = new CanaryReport(scratchHome(), { command: "canary", target: "t", l1ChainId: 1 })
		const sends = () => JSON.parse(readFileSync(report.path, "utf8")).sends
		const c = { report, node: {} } as never
		const atBroadcast: unknown[] = []
		const quiet = vi.spyOn(process.stdout, "write").mockReturnValue(true)
		onTestFinished(() => quiet.mockRestore())
		sendAndWait.mockImplementationOnce(async () => {
			atBroadcast.push(sends())
			return { status: "checkpointed", txHash: h(5), ms: 5_000, proposedMs: 2_000 }
		})
		sendAndWait.mockImplementationOnce(async () => ({ status: "unresolved", reason: "timeout", txHash: h(6), ms: 9_000 }))
		await sendProven(c, "shield", { txHash: { toString: () => h(5) } } as never, 1_234.6)
		await sendProven(c, "exitPublic", { txHash: { toString: () => h(6) } } as never)
		expect([atBroadcast, sends()]).toEqual([
			[[{ step: "shield", txHash: h(5), provingMs: 1_235 }]],
			[
				{ step: "shield", txHash: h(5), provingMs: 1_235, inclusionMs: 2_000, checkpointMs: 3_000, outcome: "checkpointed" },
				{ step: "exitPublic", txHash: h(6), outcome: "unresolved-timeout" },
			],
		])
	})
})

describe("the canary's waits on the node and the wallet", () => {
	const timeout = Object.assign(new Error("request timed out at https://rpc.example/KEY"), { name: "TimeoutError" })
	/** A read answering `outs` in order: an Error rejects, a value resolves. */
	const reads = (...outs: unknown[]) => {
		const f = vi.fn()
		for (const o of outs) o instanceof Error ? f.mockRejectedValueOnce(o) : f.mockResolvedValueOnce(o)
		return f
	}
	const approval = () => {
		const lines: string[] = []
		const waits: unknown[] = []
		const c = { log: (l: string) => lines.push(l), report: { wait: (w: unknown) => waits.push(w) }, spendIo: {} } as never
		return { c, lines, waits }
	}
	const fakeTime = () => {
		vi.useFakeTimers()
		const quiet = vi.spyOn(process.stderr, "write").mockReturnValue(true)
		onTestFinished(() => {
			vi.useRealTimers()
			quiet.mockRestore()
		})
	}

	it("read again past failed reads, and end as READ_FAULT only after more than MAX_FAULTS in a row", async () => {
		fakeTime()
		const a = approval()
		activePath.mockReset().mockRejectedValueOnce(timeout).mockResolvedValueOnce({})
		const approving = waitApproved(a.c, 7n, "birthRoot", "birth")
		// Each wait is handled from the start: it settles while the timers run, before its assertion awaits it.
		approving.catch(() => {})
		await vi.advanceTimersByTimeAsync(15_000)
		await expect(approving).resolves.toBeUndefined()
		// An answered read restarts the count: five faults, a pending answer, five more, then the note.
		const F = timeout
		const flaky = reads(F, F, F, F, F, 0, F, F, F, F, F, 1)
		const syncing = until(flaky, (v) => v === 1, "NOTES_NOT_SYNCED", "the note never showed", 12, 0)
		const dead = reads(...Array.from({ length: MAX_FAULTS + 1 }, () => F))
		const failing = until(dead, () => true, "NOTES_NOT_SYNCED", "the note never showed", 30, 0)
		for (const wait of [syncing, failing]) wait.catch(() => {})
		await vi.runAllTimersAsync()
		await Promise.all([
			expect(syncing).resolves.toBe(1),
			expect(failing).rejects.toThrow(/^READ_FAULT: 6 failed reads in a row in the NOTES_NOT_SYNCED wait, the last TimeoutError$/),
		])
		expect([a.lines, a.waits, activePath.mock.calls.length, flaky.mock.calls.length, dead.mock.calls.length]).toEqual([
			["waiting for the birth root", "READ_FAULT TimeoutError absorbed (1 of 5) by the BIRTH_ROOT_TIMEOUT wait"],
			["birthRoot"],
			2,
			12,
			MAX_FAULTS + 1,
		])
	})

	it("end at once on a read's verdict, and count failed reads toward a wait's reads", async () => {
		fakeTime()
		const a = approval()
		const mismatch = new SnapshotError("RootMismatch", "poolRoot")
		activePath.mockReset().mockRejectedValueOnce(mismatch).mockResolvedValueOnce({})
		const approving = waitApproved(a.c, 7n, "birthRoot", "birth")
		const stale = reads(timeout, 0, 0, 1)
		const syncing = until(stale, (v) => v === 1, "NOTES_NOT_SYNCED", "the note never showed", 3, 0)
		// Each wait is handled from the start: it rejects while the timers run, before its assertion awaits it.
		for (const wait of [approving, syncing]) wait.catch(() => {})
		await vi.runAllTimersAsync()
		await Promise.all([
			expect(approving).rejects.toBe(mismatch),
			expect(syncing).rejects.toThrow(/^NOTES_NOT_SYNCED: the note never showed$/),
		])
		expect([activePath.mock.calls.length, a.waits, stale.mock.calls.length]).toEqual([1, [], 3])
	})
})
