import type { Address, Hash } from "viem"
import { describe, expect, test, vi } from "vitest"
import { type DepositDeps, runDeposit } from "./deposit"
import type { DepositIntent, DepositStepOutcome } from "./ports"
import type { SendContext } from "./sends"

const OWNER: Address = "0x00000000000000000000000000000000000000A1"
const OTHER: Address = "0x00000000000000000000000000000000000000B2"
const CHAIN = 31337
const INTENT: DepositIntent = {
	id: "i",
	value: 100n,
	fee: 1n,
	debit: 101n,
	steps: [
		{ id: "i.0", kind: "mint", amount: 101n },
		{ id: "i.1", kind: "approve", amount: 101n },
		{ id: "i.2", kind: "deposit", amount: 100n },
	],
}

/** A port whose steps run their handoff, then answer from `outcomes` (done by default). */
function rig(outcomes: DepositStepOutcome[] = []) {
	const ctx: { now: SendContext & { owner: Address | null } } = {
		now: { owner: OWNER, account: OWNER, chainId: CHAIN, epoch: null, aztecAccounts: [] },
	}
	const sent: string[] = []
	const port: DepositDeps["port"] = {
		prepare: vi.fn(async () => INTENT),
		run: vi.fn(async (_intent: string, step: string, handoff: () => void): Promise<DepositStepOutcome> => {
			handoff()
			sent.push(step)
			return outcomes.shift() ?? { status: "done", txHash: `0x${sent.length.toString(16).padStart(64, "0")}` as Hash }
		}),
	}
	let current = true
	const deps: DepositDeps = { port, owner: OWNER, live: () => ctx.now, chainId: CHAIN, current: () => current }
	return { ctx, sent, port, deps, stop: () => (current = false) }
}

describe("a deposit run", () => {
	test("refuses another account or chain before proving", async () => {
		for (const [now, code] of [
			[{ account: OTHER }, "DEPOSIT_FROM_OWNER"],
			[{ chainId: 1 }, "CHAIN_MISMATCH"],
		] as const) {
			const r = rig()
			r.ctx.now = { ...r.ctx.now, ...now }
			expect(await runDeposit(r.deps, 100n, () => {})).toEqual({ ok: false, code })
			expect(r.port.prepare).not.toHaveBeenCalled()
		}
	})

	test("asks the wallet for nothing more once the account changes, the owner signs out or the dialog stops it", async () => {
		const changes: ((r: ReturnType<typeof rig>) => void)[] = [
			(r) => (r.ctx.now = { ...r.ctx.now, account: OTHER }),
			(r) => (r.ctx.now = { ...r.ctx.now, owner: null }),
			(r) => r.stop(),
		]
		for (const change of changes) {
			const r = rig()
			const result = await runDeposit(r.deps, 100n, (e) => e.kind === "done" && change(r))
			expect(result).toEqual({ ok: false, code: "CONTEXT_CHANGED", at: 1 })
			expect(r.sent).toEqual(["i.0"])
		}
	})

	test("stops at the first step that does not end done, saying whether it may have gone out", async () => {
		const tx = `0x${"ab".repeat(32)}` as Hash
		const uncertain = rig([
			{ status: "done", txHash: tx },
			{ status: "uncertain", txHash: tx },
		])
		expect(await runDeposit(uncertain.deps, 100n, () => {})).toEqual({
			ok: false,
			code: "DEPOSIT_UNCERTAIN",
			at: 1,
			uncertain: true,
			txHash: tx,
		})
		expect(uncertain.sent).toEqual(["i.0", "i.1"])
		const ok = rig()
		expect((await runDeposit(ok.deps, 100n, () => {})).ok).toBe(true)
		expect(ok.sent).toEqual(["i.0", "i.1", "i.2"])
	})
})
