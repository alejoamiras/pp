import { describe, expect, test, vi } from "vitest"
import { fixtureExits } from "./exits"
import { selectedAccount } from "./l1"
import { ACCOUNTS } from "./seed"
import { createWorld, type KeyValue } from "./world"

const memory = (): KeyValue => {
	const m = new Map<string, string>()
	return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) }
}

describe("the fixture's Collect all", () => {
	// Fails if the fixture refuses a whole batch for one exit still proving, which the real batch leaves out.
	test("leaves out an exit still proving and pays the rest, and sends nothing when none is left to pay", async () => {
		const w = createWorld({ chainId: 31337, storage: memory() })
		const exit = (index: number, readyAtAztecBlock: number) => ({
			deployment: w.deployment.id,
			l2TxHash: `0x${"ab".repeat(32)}` as const,
			messageIndexInTx: index,
			kind: "public" as const,
			payee: ACCOUNTS.owner,
			amount: 1n,
			label: 0n,
			readyAtAztecBlock,
		})
		w.update((s) => s.exits.push(exit(0, w.aztecBlock()), exit(1, w.aztecBlock() + 2)))
		const port = fixtureExits(w)
		const [ready, proving] = (await port.tickets(ACCOUNTS.owner)).map((r) => r.ticket)
		const from = { sender: selectedAccount(w), demo: false }
		const handoff = vi.fn()
		expect(await port.settleBatch([proving!], from, { handoff })).toEqual([{ kind: "refused" }])
		expect(handoff).not.toHaveBeenCalled()
		const outcomes = await port.settleBatch([ready!, proving!], from, { handoff })
		expect(outcomes.map((o) => o.kind)).toEqual(["collected", "refused"])
		expect(handoff).toHaveBeenCalledOnce()
	})
})
