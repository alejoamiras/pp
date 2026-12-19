import { describe, expect, it } from "vitest"
import type { BridgeClient } from "../../../src/client/bridge-client"
import { settleBatchGas } from "../../../src/client/settle-batch"
import type { ExitTicket } from "../../../src/client/types"
import { sender } from "./support/actors"
import { exitKit, freshPayee } from "./support/exit-kit"
import { l1Client } from "./support/stack"

const k = exitKit("exit")
const payee = freshPayee()
let client: BridgeClient
let b: ExitTicket[] = []

describe("exit", () => {
	it("E1 a ragequit is refused unsigned, settles co-signed on beats alone, and an identical exit in a later epoch stays ready while it does", async () => {
		await k.timed("E1", async () => {
			const fx = await k.claimed(100n, [10n, 10n, 10n])
			client = fx.client
			const ra = await k.ragequit(fx.holder, payee, fx.label, [10n])
			const [a, ...none] = await client.exitTickets({ payee })
			expect(none).toEqual([])
			// No outside Ethereum transaction until the ticket is ready: the heartbeat's beats alone prove it.
			const seen = await k.until(client, a!, "ready")
			console.log(`[exit] E1 ticket a read ${seen.join(" → ")} from its first live read`)

			await k.intoLaterEpoch(Number(ra.epochNumber))
			const rb = await k.ragequit(fx.holder, payee, fx.label, [10n, 10n])
			expect(Number(rb.epochNumber)).toBeGreaterThan(Number(ra.epochNumber))
			b = (await client.exitTickets({ payee })).filter((t) => t.l2TxHash === rb.txHash.toString())
			const { l2TxHash: _, messageIndexInTx: __, ...content } = a!
			expect(b.map(({ l2TxHash: _t, messageIndexInTx: _i, ...rest }) => rest)).toEqual([content, content])
			await k.until(client, b[0]!, "ready")

			const l1 = await sender(k.m)
			// Without a signature the portal refuses the ragequit, and the ticket stays ready.
			const unsigned = k.clientWith({ signExit: async () => "0x" })
			await expect(unsigned.settle(a!, l1)).rejects.toMatchObject({
				code: "SIMULATION_REVERTED",
				revert: "ECDSAInvalidSignatureLength",
			})
			expect(await client.exitStatus(a!)).toBe("ready")
			await client.settle(a!, l1)
			expect(await client.exitStatus(a!)).toBe("settled")
			expect(await client.exitStatus(b[0]!)).toBe("ready")
			expect(await k.balanceOf(payee)).toBe(10n)
		})
	})

	it("E3 the two identical exits of one transaction take message indices 0 and 1; one paid at the other's leaf leaves each reading its own status, and the other settles at the leaf left free", async () => {
		await k.timed("E3", async () => {
			expect(b.map((t) => t.messageIndexInTx)).toEqual([0, 1])
			const [b0, b1] = b as [ExitTicket, ExitTicket]
			await k.until(client, b1, "ready")
			const crosswise = await k.settleAt(b0, b1)
			expect([await client.exitStatus(b0), await client.exitStatus(b1)]).toEqual(["settled", "ready"])
			const l1 = await sender(k.m)
			const own = await client.settle(b1, l1)
			expect(own).not.toBe(crosswise)
			expect(await client.settle(b0, l1)).toBe(crosswise)
			for (const t of b) expect(await client.exitStatus(t)).toBe("settled")
			expect(await k.balanceOf(payee)).toBe(30n)
		})
	})

	it("E4 a batch through Multicall3 on the real Outbox pays four tickets to a fresh payee in one transaction at its own gas limit, then reads them all as already and sends nothing", async () => {
		await k.timed("E4", async () => {
			const fx = await k.claimed(100n, [10n, 10n, 10n, 10n])
			const to = freshPayee()
			await k.ragequit(fx.holder, to, fx.label, [10n, 10n, 10n, 10n])
			const tickets = await fx.client.exitTickets({ payee: to })
			expect(tickets).toHaveLength(4)
			for (const t of tickets) await k.until(fx.client, t, "ready")
			const paths = await Promise.all(tickets.map(async (t) => (await k.witness(t))!.path))
			const l1 = await sender(k.m)
			const outcomes = await fx.client.settleBatch(tickets, l1)
			const batch = outcomes[0]?.kind === "collected" ? outcomes[0].tx : undefined
			expect(batch).toBeDefined()
			// The payee's first balance write and the epoch's bitmap word both land in this batch: an inner
			// settle the limit starved would read failed here, or refused by the simulation at that limit.
			expect(outcomes).toEqual(tickets.map(() => ({ kind: "collected", tx: batch })))
			const { gas } = await l1Client(k.m).getTransaction({ hash: batch! })
			const { gasUsed } = await l1Client(k.m).getTransactionReceipt({ hash: batch! })
			console.log(`[exit] E4 a batch of ${tickets.length} settles at path ${paths[0]?.length} used ${gasUsed} of its ${gas} gas`)
			expect(gas).toBe(settleBatchGas(paths))
			expect(await k.balanceOf(to)).toBe(40n)
			const address = l1.account!.address
			const nonce = await l1Client(k.m).getTransactionCount({ address })
			expect(await fx.client.settleBatch(tickets, l1)).toEqual(tickets.map(() => ({ kind: "already", tx: batch })))
			expect(await l1Client(k.m).getTransactionCount({ address })).toBe(nonce)
		})
	})
})
