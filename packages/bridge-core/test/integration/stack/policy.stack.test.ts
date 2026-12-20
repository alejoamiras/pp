import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { computeNoteHashNonce, computeUniqueNoteHash } from "@aztec-labs/stdlib/hash"
import { claimNullifier } from "@pp/bridge-spec/aztec"
import { siloedNullifier } from "@pp/bridge-spec/aztec/notes"
import { s1Signer } from "@pp/tee-policy/s1"
import { DEV_ENCLAVE_KEY } from "@pp/tee-signer"
import { privateKeyToAccount } from "viem/accounts"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { receiptFor } from "../../../src/chain/tx-effect"
import { type Cosign, type ExitProof, settleData } from "../../../src/client/exits-chain"
import { bridgeNode } from "../../../src/client/node-transport"
import { s1In, settlePublicParts, settleRequestFor } from "../../../src/client/settle-request"
import type { ExitTicket } from "../../../src/client/types"
import { claimsValidityRequest, publishedS1, validityLinkOf, withS1 } from "../../../src/client/validity-request"
import { rollupEndpointsOf } from "../../../src/generation-bindings"
import { withOneOutputSeed } from "../../../src/output-seed"
import { send, sender } from "./support/actors"
import { exitKit, freshPayee, oneTransaction } from "./support/exit-kit"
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
	it("TP1 claims: two bridged notes claimed in one transaction publish the signer's sealed S1, which lists exactly the transaction's claim nullifiers and notes", async () => {
		await k.timed("TP1", async () => {
			const { session, client, holder, receipts } = await k.bridged(100n, [40n, 30n])
			const dev = k.dev()
			const node = bridgeNode(k.m.aztecNode)
			const token = AztecAddress.fromStringUnsafe(k.m.bridge.token)
			const seed = Fr.random()
			const claims = withOneOutputSeed(
				oneTransaction(await Promise.all(receipts.map((r) => client.claimPayload(session, r)))),
				token,
				seed,
			)
			const anchor = (await dev.wallet.simulateTx(claims, { from: holder.address })).publicInputs.constants.anchorBlockHeader
			const { rollupVersion } = await rollupEndpointsOf(node)
			const link = await validityLinkOf({ manifest: k.m, rollupVersion, reader: k.chain, node })
			const drafts = await Promise.all(receipts.map((r) => client.claimInput(session, r)))
			const request = await claimsValidityRequest(node, link, drafts, { recipient: holder.address, seed, anchor })
			const answer = await signer.signValidity(request)
			if (!answer.ok) throw new Error(`the policy signer refused the claims: ${answer.error}`)
			const s1 = await publishedS1(k.chain, link.core.teeRegistry, answer.result)
			const receipt = await send(dev, holder.address, await withS1(claims, token, s1))

			// Read back from the chain: the S1 the transaction published, its signer, and the effects it lists.
			const effect = (await receiptFor(node, receipt.txHash))?.txEffect
			if (!effect) throw new Error("the node has no effect for the claim transaction")
			const published = await s1In(effect, link.core.token)
			const signedBy = s1Signer(published)?.address.toLowerCase()
			expect(signedBy).toBe(signer.address.toLowerCase())
			expect(signedBy).not.toBe(privateKeyToAccount(DEV_ENCLAVE_KEY).address.toLowerCase())
			// Each claim's hub-siloed message nullifier, derived from its own salt and message, in claim order.
			const claimed = await Promise.all(
				drafts.map(async (d) => {
					const inner = await claimNullifier(link.core.hub, d.messageKey, d.claimSalt, holder.address.toString())
					return new Fr(
						await siloedNullifier({ contract: inner.contractAddress, nullifier: inner.nullifier.toBigInt() }),
					).toString()
				}),
			)
			expect(new Set(claimed).size).toBe(2)
			expect(published.requiredNullifiers).toEqual(claimed)
			const spent = new Set(effect.nullifiers.map((n) => n.toString()))
			for (const n of claimed) expect(spent.has(n)).toBe(true)
			// The transaction's j-th note hash is the S1's j-th siloed note hash under the j-th nonce: claim i minted output i.
			expect(published.siloedNoteHashes).toHaveLength(effect.noteHashes.length)
			const unique = await Promise.all(
				published.siloedNoteHashes.map(async (h, j) =>
					(await computeUniqueNoteHash(await computeNoteHashNonce(effect.nullifiers[0]!, j), Fr.fromHexString(h))).toString(),
				),
			)
			expect(unique).toEqual(effect.noteHashes.map((h) => h.toString()))
		})
	})
	it.todo("TP1 transfer and a two-label exit_private_pair settle on the signer's S1 and S2")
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
