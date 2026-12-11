import { readFileSync } from "node:fs"
import type { Hex } from "viem"
import { describe, expect, it, onTestFinished, vi } from "vitest"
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
	it("read again past a failed read, and end as READ_FAULT only after more than MAX_FAULTS in a row", async () => {
		vi.useFakeTimers()
		const quiet = vi.spyOn(process.stderr, "write").mockReturnValue(true)
		onTestFinished(() => {
			vi.useRealTimers()
			quiet.mockRestore()
		})
		const timeout = Object.assign(new Error("request timed out"), { name: "TimeoutError" })
		const waits: unknown[] = []
		const c = { log: () => {}, report: { wait: (w: unknown) => waits.push(w) }, spendIo: {} } as never
		activePath.mockRejectedValueOnce(timeout).mockResolvedValueOnce({})
		const approved = expect(waitApproved(c, 7n, "birthRoot", "birth")).resolves.toBeUndefined()
		await vi.advanceTimersByTimeAsync(15_000)
		await approved
		const read = vi.fn().mockRejectedValue(timeout)
		const synced = expect(until(read, () => true, "NOTES_NOT_SYNCED", "the note never showed", 30, 0)).rejects.toThrow(
			/^READ_FAULT: 6 failed reads in a row in the NOTES_NOT_SYNCED wait, the last TimeoutError$/,
		)
		await vi.runAllTimersAsync()
		await synced
		expect([activePath.mock.calls.length, waits, read.mock.calls.length]).toEqual([2, ["birthRoot"], MAX_FAULTS + 1])
	})
})
