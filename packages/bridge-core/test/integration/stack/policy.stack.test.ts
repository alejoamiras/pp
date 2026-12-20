import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { type Cosign, type ExitProof, settleData } from "../../../src/client/exits-chain"
import { settlePublicParts, settleRequestFor } from "../../../src/client/settle-request"
import type { ExitTicket } from "../../../src/client/types"
import { sender } from "./support/actors"
import { exitKit, freshPayee } from "./support/exit-kit"
import { type PolicySigner, policySigner, withoutS1 } from "./support/policy-kit"
import { standInRagequits } from "./support/stand-in-s1"

const k = exitKit("policy")
let signer: PolicySigner

beforeAll(async () => {
	signer = await policySigner(k.m)
})

afterAll(async () => {
	await signer?.close()
})

type Context = Awaited<ReturnType<typeof k.settleContext>>

/** Each ticket's co-signature from the policy signer, against its proof's pin. */
async function cosignEach(c: Context, tickets: readonly ExitTicket[], proofs: readonly ExitProof[]): Promise<Cosign[]> {
	const cosigns: Cosign[] = []
	for (const [i, t] of tickets.entries()) {
		const answer = await signer.cosignSettleOnceFinal(await settleRequestFor(c, t, proofs[i]!.at))
		if (!answer.ok) throw new Error(`the policy signer refused ticket ${i}: ${answer.error}`)
		cosigns.push(answer.result)
	}
	return cosigns
}

describe("the policy signer, out of process", () => {
	it.todo("TP1 deposit, claim, transfer and a two-label exit_private_pair settle on the signer's S1 and S2")
	it.todo("TP2 a de-listed label's transfer is refused S1, and its ragequit settles")

	it("TP3 an honest exit that published no S1 is refused S2 by the policy signer, and nothing settles", async () => {
		await k.timed("TP3", async () => {
			const { client, holder, label } = await k.claimed(100n, [40n])
			const payee = freshPayee()
			await k.ragequit(holder, payee, label, [10n])
			const [ticket, ...rest] = await client.exitTickets({ payee })
			expect(rest).toEqual([])
			await k.until(client, ticket!, "ready")
			const c = await k.settleContext()
			const { at } = (await k.witness(ticket!))!
			await expect(settleRequestFor(c, ticket!, at)).rejects.toMatchObject({ code: "S1_MISSING" })
			// A client that skips its own S1 check sends the public parts, the S1 parts left as placeholders.
			const { effect: _, teeRegistry: __, ...parts } = await settlePublicParts(c, ticket!, at)
			expect(await signer.cosignSettleOnceFinal(withoutS1(parts))).toEqual({ ok: false, error: "S2_S1_MISSING" })
			expect(await k.balanceOf(payee)).toBe(0n)
			expect(await client.exitStatus(ticket!)).toBe("ready")
		})
	})

	it("TP4 two identical exits each settle once on the policy signer's S2; a third settle of either exit id reverts at either leaf; a failed settle rolls back, then settles", async () => {
		await k.timed("TP4", async () => {
			const { client, holder, label } = await k.claimed(100n, [40n])
			const payee = freshPayee()
			const c = await k.settleContext()
			const tickets = await standInRagequits(k, c, { holder: holder.address, label, payee, amounts: [10n, 10n] })
			for (const t of tickets) await k.until(client, t, "ready")
			const proofs = await Promise.all(tickets.map(async (t) => (await k.witness(t))!))
			const cosigns = await cosignEach(c, tickets, proofs)
			expect(cosigns[0]!.exitId).not.toBe(cosigns[1]!.exitId)

			const l1 = await sender(k.m)
			const to = c.deployment.portal
			const data = (i: number, leaf: number) => settleData(tickets[i]!, proofs[leaf]!, cosigns[i]!)
			const settle = (i: number, gas?: bigint) =>
				l1.sendTransaction({ account: l1.account!, chain: l1.chain, to, data: data(i, i), gas })
			const gas = await k.chain.estimateGas({ account: l1.account!, to, data: data(0, 0) })
			const failed = await settle(0, gas / 2n)
			expect((await k.chain.waitForTransactionReceipt({ hash: failed })).status).toBe("reverted")
			expect(await k.balanceOf(payee)).toBe(0n)
			expect(await client.exitStatus(tickets[0]!)).toBe("ready")

			for (const i of [0, 1]) {
				expect((await k.chain.waitForTransactionReceipt({ hash: await settle(i) })).status).toBe("success")
				expect(await k.balanceOf(payee)).toBe(10n * BigInt(i + 1))
			}
			for (const [i, leaf] of [
				[0, 0],
				[0, 1],
				[1, 0],
				[1, 1],
			] as const)
				await expect(k.chain.call({ account: l1.account!, to, data: data(i, leaf) })).rejects.toThrow()
			expect(await k.balanceOf(payee)).toBe(20n)
			for (const t of tickets) expect(await client.exitStatus(t)).toBe("settled")
		})
	})

	it.todo("TP5 a label swap, and a ragequit under a label other than its input's, are refused S1")
	it.todo("TP6 a zero-input request is refused S1, and a repeated or replayed request spends no budget")
})
