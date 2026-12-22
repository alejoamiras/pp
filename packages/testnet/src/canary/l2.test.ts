import { readFileSync } from "node:fs"
import type { Hex } from "viem"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { CanaryReport } from "../report"
import { scratchHome } from "../test-support"

const { sendAndWait } = vi.hoisted(() => ({ sendAndWait: vi.fn() }))
vi.mock("@pp/bridge-core/account", async (actual) => ({ ...(await actual<typeof import("@pp/bridge-core/account")>()), sendAndWait }))

const { landed, sendProven } = await import("./l2")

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
		await sendProven(c, "claim", { txHash: { toString: () => h(5) } } as never, 1_234.6)
		await sendProven(c, "ragequit", { txHash: { toString: () => h(6) } } as never)
		expect([atBroadcast, sends()]).toEqual([
			[[{ step: "claim", txHash: h(5), provingMs: 1_235 }]],
			[
				{ step: "claim", txHash: h(5), provingMs: 1_235, inclusionMs: 2_000, checkpointMs: 3_000, outcome: "checkpointed" },
				{ step: "ragequit", txHash: h(6), outcome: "unresolved-timeout" },
			],
		])
	})

	it("lets only a checkpointed send through, naming the step and the outcome of any other", () => {
		expect(() => landed({ status: "checkpointed", txHash: h(5) } as never, "claim")).not.toThrow()
		expect(() => landed({ status: "reverted", txHash: h(5) } as never, "claim")).toThrow(/^REVERTED: claim in L2 tx 0x0+5$/)
		expect(() => landed({ status: "unresolved", reason: "dropped", txHash: h(6) } as never, "ragequit")).toThrow(
			/^UNRESOLVED_DROPPED: ragequit in L2 tx 0x0+6$/,
		)
	})
})
