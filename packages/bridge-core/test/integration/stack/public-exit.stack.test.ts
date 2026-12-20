import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { publicInput } from "@pp/tee-policy/constrained"
import { verifyAndDecodeArchivedTxEffects } from "@pp/tee-policy/verify-and-decode-tx-effects"
import { LocalEnclave } from "@pp/tee-signer"
import { describe, expect, it } from "vitest"
import { labelledTokenArtifact } from "../../../src/artifacts"
import { callPayload, sponsored } from "../../../src/client/payload"
import { exitMessageHash } from "../../../src/client/exits-chain"
import { outputSeedCapsule } from "../../../src/output-seed"
import { settleBatchGas } from "../../../src/client/settle-batch"
import { settlePublicParts, settleRequestFor } from "../../../src/client/settle-request"
import { labelBalance, publicBalance, send, sender } from "./support/actors"
import { exitKit, freshPayee } from "./support/exit-kit"
import { poolPath } from "./support/pool-path"

const k = exitKit("public-exit")
/** Any key the registry lacks. */
const STRANGER_KEY = "0x000000000000000000000000000000000000000000000000000000000005742a"

describe("public exit", () => {
	it("X1 unshields 25 of a claimed 40, exits that public balance, builds its settle request's public parts, is refused unsigned and forged, and settles exactly 25 co-signed", async () => {
		await k.timed("X1", async () => {
			const { client, holder, label } = await k.claimed(100n, [40n])
			const dev = k.dev()
			// The suite runs one file at a time and every approval is an actor's own call, so no other
			// label is approved between this read and the unshield's inclusion.
			const path = await poolPath(k.m, dev, label)
			const arg = { index: path.index, depth: path.depth, siblings: [...path.siblings] }
			const unshield = await callPayload(
				labelledTokenArtifact,
				dev.token,
				"unshield",
				[25n, new Fr(label), arg],
				[outputSeedCapsule(dev.token)],
			)
			await send(dev, holder.address, await sponsored(unshield))
			expect(await labelBalance(dev, holder.address, label)).toBe(15n)
			expect(await publicBalance(dev, holder.address)).toBe(25n)

			const payee = freshPayee()
			const burn = await send(dev, holder.address, await client.exitPublicPayload({ payee, amount: 25n }))
			expect(await publicBalance(dev, holder.address)).toBe(0n)

			const [ticket, ...rest] = await client.exitTickets({ payee })
			expect(rest).toEqual([])
			expect(ticket).toMatchObject({ kind: "public", payee, amount: 25n, l2TxHash: burn.txHash.toString() })
			await k.until(client, ticket!, "ready")
			// T's effect proves into the proven archive under the policy's own checks; no token emits an S1 yet, so
			// the whole request is refused for it.
			const c = await k.settleContext()
			const { at } = (await k.witness(ticket!))!
			const parts = await settlePublicParts(c, ticket!, at)
			const archive = publicInput(Fr.fromHexString(parts.archiveRoot), "the proven archive at the witness's header")
			const { txEffect } = await verifyAndDecodeArchivedTxEffects(parts.tx, archive)
			expect(txEffect.txHash.toString()).toBe(ticket!.l2TxHash)
			expect(txEffect.l2ToL1Msgs[parts.indexInTx]).toEqual(exitMessageHash(c.deployment, ticket!))
			expect(parts.checkpointNumber).toBeGreaterThan(0n)
			await expect(settleRequestFor(c, ticket!, at)).rejects.toMatchObject({ code: "S1_MISSING" })
			const l1 = await sender(k.m)
			// The client sends nothing without an enclave; the portal refuses an empty signature and a stranger's.
			await expect(k.clientWith().settle(ticket!, l1)).rejects.toMatchObject({ code: "COSIGNER_MISSING" })
			const refusals = [
				[{ signExit: async () => "0x" as const }, "ECDSAInvalidSignatureLength"],
				[new LocalEnclave(STRANGER_KEY), "UnregisteredSigner"],
			] as const
			for (const [cosigner, revert] of refusals)
				await expect(k.clientWith(cosigner).settle(ticket!, l1)).rejects.toMatchObject({ code: "SIMULATION_REVERTED", revert })
			expect(await k.balanceOf(payee)).toBe(0n)

			const proof = (await k.witness(ticket!))!.path
			const tx = await client.settle(ticket!, l1)
			expect(await k.balanceOf(payee)).toBe(25n)
			const { gasUsed } = await k.chain.getTransactionReceipt({ hash: tx })
			console.log(`[public-exit] co-signed settle at path ${proof.length} used ${gasUsed} gas`)
			// A lone settle pays every cold access a batch's first one does, so without its base it must fit one
			// ticket's share of a batch after the 1/64 its call holds back.
			const share = ((settleBatchGas([proof]) - settleBatchGas([])) * 63n) / 64n
			expect(gasUsed - 21_000n).toBeLessThan(share)
			expect(await client.exitStatus(ticket!)).toBe("settled")
		})
	})
})
