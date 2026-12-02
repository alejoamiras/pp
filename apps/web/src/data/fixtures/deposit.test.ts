import type { Address, Hash } from "viem"
import { describe, expect, test, vi } from "vitest"
import { depositPlans } from "../../test-utils/deposit-plans"
import { codeOf } from "../errors"
import { FIXTURE_DEPOSIT, fixtureDeposit } from "./deposit"
import { createWorld } from "./world"

const OWNER: Address = "0x00000000000000000000000000000000000000A1"
const VALUE = 100_000_000n
const DEBIT = VALUE + (VALUE * FIXTURE_DEPOSIT.feeBps) / 10_000n

/** The fixture port over a world whose owner starts at `start`, with a wallet that counts what it is asked to send. */
function port(start: { balance: bigint; allowance: bigint }) {
	const w = createWorld({ chainId: 31337, storage: null })
	w.update((s) => {
		s.poolAsset = { ...start }
	})
	const asked = { sends: 0 }
	const provider = {
		request: async () => {
			asked.sends++
			return `0x${asked.sends.toString(16).padStart(64, "0")}` as Hash
		},
	}
	return { w, asked, deposit: fixtureDeposit({ w, provider, owner: OWNER }, () => {}) }
}

const refusal = (p: Promise<unknown>) => p.then(() => "resolved", codeOf)

describe("the fixture deposit port", () => {
	test("plans the stack port's steps for each standing balance and allowance, and the deposit leaves no allowance standing", async () => {
		for (const { start, steps } of depositPlans(VALUE, DEBIT)) {
			const { w, deposit } = port(start)
			const intent = await deposit.prepare(VALUE)
			expect(intent.steps.map((s) => [s.kind, s.amount])).toEqual(steps)
			for (const s of intent.steps) expect((await deposit.run(intent.id, s.id, () => {})).status).toBe("done")
			expect(w.s.poolAsset?.allowance).toBe(0n)
		}
	})

	test("refuses the deposit step, asking the wallet nothing, once the allowance is no longer exactly the debit, and the intent stays ended", async () => {
		const starts = [
			{ balance: 2n * DEBIT, allowance: 0n },
			{ balance: 2n * DEBIT, allowance: DEBIT },
		]
		const changes = [5n * DEBIT, DEBIT + 1n, DEBIT - 1n, 0n]
		for (const [start, changed] of starts.flatMap((s) => changes.map((a) => [s, a] as const))) {
			const { w, asked, deposit } = port(start)
			const intent = await deposit.prepare(VALUE)
			for (const s of intent.steps.slice(0, -1)) expect((await deposit.run(intent.id, s.id, () => {})).status).toBe("done")
			const before = [asked.sends, w.s.notes.length]
			// Another tab or app moves the allowance after the approvals.
			w.update((s) => {
				s.poolAsset = { balance: start.balance, allowance: changed }
			})
			const last = intent.steps.at(-1)?.id as string
			const handoff = vi.fn()
			expect(await refusal(deposit.run(intent.id, last, handoff)), `${start.allowance} ${changed}`).toBe("DEPOSIT_ALLOWANCE_CHANGED")
			expect(await refusal(deposit.run(intent.id, last, handoff))).toBe("DEPOSIT_STEP_REFUSED")
			expect([asked.sends, w.s.notes.length, handoff.mock.calls.length]).toEqual([...before, 0])
		}
	})

	test("reads the allowance once, after a held handoff: a change while the step waits refuses it, and one undone by then does not", async () => {
		const turn = () => new Promise((r) => setTimeout(r, 0))
		const cases = [
			{ before: DEBIT, during: 0n, ends: ["DEPOSIT_ALLOWANCE_CHANGED", 0] },
			{ before: 0n, during: DEBIT, ends: ["done", 1] },
		] as const
		for (const { before, during, ends } of cases) {
			const { w, asked, deposit } = port({ balance: 2n * DEBIT, allowance: DEBIT })
			const intent = await deposit.prepare(VALUE)
			const step = intent.steps[0]?.id as string
			const allow = (allowance: bigint) =>
				w.update((s) => {
					s.poolAsset = { balance: 2n * DEBIT, allowance }
				})
			w.update((s) => {
				s.handoffsHeld = true
			})
			allow(before)
			const running = deposit.run(intent.id, step, () => {}).then((o) => o.status, codeOf)
			await turn()
			allow(during)
			await turn()
			w.update((s) => {
				s.handoffsHeld = false
			})
			expect([await running, asked.sends], `${before} ${during}`).toEqual(ends)
		}
	})
})
