import { setTimeout as sleep } from "node:timers/promises"
import { afterAll, describe, expect, it } from "vitest"
import { type Cosign, type ExitProof, settleData } from "../../../src/client/exits-chain"
import { settleRequestFor } from "../../../src/client/settle-request"
import type { ExitTicket } from "../../../src/client/types"
import { sender } from "./support/actors"
import { exitKit, freshPayee } from "./support/exit-kit"
import {
	type Answer,
	claimedWithS1,
	exitS1Signer,
	type PolicySigner,
	policySigner,
	ragequitWithS1,
	startPolicySigner,
} from "./support/policy-kit"

const k = exitKit("policy-recovery")
const signers: PolicySigner[] = []

afterAll(async () => {
	await Promise.all(signers.map((s) => s.close()))
})

/** `signer`, closed when the file ends. */
async function kept(signer: Promise<PolicySigner>): Promise<PolicySigner> {
	signers.push(await signer)
	return signers.at(-1)!
}

type Context = Awaited<ReturnType<typeof k.settleContext>>

const cosigned = (answer: Answer<Cosign>, what: string): Cosign => {
	if (!answer.ok) throw new Error(`the policy signer refused ${what}: ${answer.error}`)
	return answer.result
}

/** `t` settled at its own leaf with `cosign`, and the receipt's status. */
async function settle(c: Context, t: ExitTicket, proof: ExitProof, cosign: Cosign) {
	const l1 = await sender(k.m)
	const data = settleData(t, proof, cosign)
	const hash = await l1.sendTransaction({ account: l1.account!, chain: l1.chain, to: c.deployment.portal, data })
	return (await k.chain.waitForTransactionReceipt({ hash })).status
}

/** Waits for the process group `pid` leads to be gone. */
async function groupEnds(pid: number): Promise<void> {
	for (const end = Date.now() + 10_000; ; await sleep(200)) {
		try {
			process.kill(-pid, 0)
		} catch {
			return
		}
		if (Date.now() > end) throw new Error(`the signer's process group ${pid} still runs`)
	}
}

describe("the policy signer's recovery, out of process", () => {
	it.todo("TR1 a wallet restored from keys alone rediscovers its notes and their S1s from the node, then exits")
	it.todo("TR2 with the label's ASP record cleared, a ragequit still settles")

	it("TR3 a stopped signer answers nothing; its restart with a new key co-signs an exit that landed before it, whose settle reverts until that key registers, then pays", async () => {
		await k.timed("TR3", async () => {
			const first = await kept(policySigner(k.m))
			const { client, holder, label, notes } = await claimedWithS1(k, first, 100n, [40n])
			const payee = freshPayee()
			const c = await k.settleContext()
			const {
				tickets: [ticket],
			} = await ragequitWithS1(k, first, { holder, notes, label, payee, amounts: [10n] })
			await k.until(client, ticket!, "ready")
			const proof = (await k.witness(ticket!))!
			const request = await settleRequestFor(c, ticket!, proof.at)
			expect(await exitS1Signer(k, request)).toEqual({ address: first.address.toLowerCase(), dev: false })
			await first.close()
			await expect(first.cosignSettle(request)).rejects.toThrow()

			const restarted = await kept(startPolicySigner(k.m))
			expect(restarted.address).not.toBe(first.address)
			const cosign = cosigned(await restarted.cosignSettleOnceFinal(request), "the landed exit")
			const l1 = await sender(k.m)
			const call = { account: l1.account!, to: c.deployment.portal, data: settleData(ticket!, proof, cosign) }
			await expect(k.chain.call(call)).rejects.toThrow()
			expect(await k.balanceOf(payee)).toBe(0n)
			expect(await client.exitStatus(ticket!)).toBe("ready")

			await restarted.register()
			expect(await settle(c, ticket!, proof, cosign)).toBe("success")
			expect(await k.balanceOf(payee)).toBe(10n)
			expect(await client.exitStatus(ticket!)).toBe("settled")
		})
	})

	it("TR4 a key with a budget of 5 co-signs five exits and dies at the sixth; requests then fail closed, its five settle, and a new key settles the sixth", async () => {
		await k.timed("TR4", async () => {
			const capped = await kept(policySigner(k.m, { signatureLimit: 5 }))
			// S1s spend a key's budget too; another key signs them, so the capped key's five signatures are all S2s.
			const s1s = await kept(policySigner(k.m))
			// Six notes of 5 in two claim transactions: each ragequit spends a note of its own, created before it.
			const { client, holder, label, notes } = await claimedWithS1(k, s1s, 100n, [5n, 5n, 5n, 5n, 5n, 5n])
			const payee = freshPayee()
			const c = await k.settleContext()
			// The sponsor's payment, three ragequits and the S1's publication fill an entrypoint's five calls.
			const amounts = [5n, 5n, 5n]
			const firstTx = await ragequitWithS1(k, s1s, { holder, notes, label, payee, amounts })
			const secondTx = await ragequitWithS1(k, s1s, { holder, notes: firstTx.notes, label, payee, amounts })
			const tickets = [...firstTx.tickets, ...secondTx.tickets]
			for (const t of tickets) await k.until(client, t, "ready")
			const proofs = await Promise.all(tickets.map(async (t) => (await k.witness(t))!))
			const requests = await Promise.all(tickets.map((t, i) => settleRequestFor(c, t, proofs[i]!.at)))
			// Both transactions' S1s, as each settle request carries them.
			const s1By = { address: s1s.address.toLowerCase(), dev: false }
			for (const req of requests) expect(await exitS1Signer(k, req)).toEqual(s1By)
			const cosigns: Cosign[] = []
			for (const [i, req] of requests.slice(0, 5).entries())
				cosigns.push(cosigned(await capped.cosignSettleOnceFinal(req), `exit ${i}`))

			expect(await capped.cosignSettleOnceFinal(requests[5]!)).toEqual({ ok: false, error: "UNAVAILABLE" })
			await groupEnds(capped.pid)
			expect(await capped.cosignSettle(requests[0]!)).toEqual({ ok: false, error: "UNAVAILABLE" })

			for (const [i, cosign] of cosigns.entries()) expect(await settle(c, tickets[i]!, proofs[i]!, cosign)).toBe("success")
			expect(await k.balanceOf(payee)).toBe(25n)
			const next = await kept(policySigner(k.m))
			const last = cosigned(await next.cosignSettleOnceFinal(requests[5]!), "the sixth exit")
			expect(await settle(c, tickets[5]!, proofs[5]!, last)).toBe("success")
			expect(await k.balanceOf(payee)).toBe(30n)
			for (const t of tickets) expect(await client.exitStatus(t)).toBe("settled")
		})
	})

	it.todo("TR5 across two generations, a pending claim, an authorized note and an outstanding ticket each finish on the first")
	it.todo("TR6 an unshield in the new generation, whose public exit is refused")
})
