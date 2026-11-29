import { readFileSync } from "node:fs"
import type { Hex } from "viem"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { CanaryReport } from "../report"
import { scratchHome } from "../test-support"

const { sendAndWait } = vi.hoisted(() => ({ sendAndWait: vi.fn() }))
vi.mock("@pp/bridge-core/account", async (actual) => ({ ...(await actual<typeof import("@pp/bridge-core/account")>()), sendAndWait }))

const { sendProven } = await import("./l2")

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
