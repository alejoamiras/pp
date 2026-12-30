/**
 * The widest screened send, on the experimental stack's signer: its own file and job, since its setup (43 bridged notes
 * and 15 claims) outlasts every other policy case together. The stack's devices simulate their proofs, so no time here
 * measures proving.
 */
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { SPEND_WINDOW } from "@pp/bridge-spec"
import { checkValidity } from "@pp/tee-policy/validity"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { exitKit } from "./support/exit-kit"
import { claimedWithS1, type PolicySigner, suiteSigner } from "./support/policy-kit"
import { s1Checks } from "./support/s1-checks"
import { landed, provenWithS1, screenedLabelsTransfer } from "./support/screened-kit"

const k = exitKit("policy-labels")
let signer: PolicySigner

beforeAll(async () => {
	signer = await suiteSigner(k.m)
})

afterAll(async () => {
	await signer?.close()
})

const { signerS1In, expectListedHeldOnce } = s1Checks(k.m.aztecNode, () => signer)

describe("the policy signer, out of process, at the widest send", () => {
	it.skipIf(!k.m.bridge.signer)(
		"TP1 labels: one transfer_private_labels of eight labels holding 43 notes, the most one send packs, to an account never paid before, lands with the signer's S1, which lists its spends and outputs and expires it SPEND_WINDOW after the S1's anchor",
		async () => {
			await k.timed("TP1 labels", async () => {
				// The nullifier rule's ceiling at eight labels, with each part's change and the recipient's handshake.
				const counts = [6, 6, 6, 6, 6, 6, 6, 1]
				const labels = await k.timed("TP1 labels setup", async () => {
					const first = await claimedWithS1(k, signer, 100n, Array(counts[0]).fill(10n))
					const rest = []
					for (const n of counts.slice(1)) rest.push(await claimedWithS1(k, signer, 100n, Array(n).fill(10n), first.holder))
					return [first, ...rest]
				})
				const holder = labels[0]!.holder
				const parts = labels.map((c) => ({ label: c.label, amount: c.notes.reduce((sum, n) => sum + n.note.value, 0n) - 5n }))
				const to = await AztecAddress.random()
				const t = await screenedLabelsTransfer(k, { holder, notes: labels.flatMap((c) => c.notes), to, parts })
				expect([t.spends.length, t.outputs.length]).toEqual([43, 16])
				const { request, proven } = await provenWithS1(k, signer, t)
				expect(proven.tx.data.expirationTimestamp).toBe(request.anchor.globalVariables.timestamp + SPEND_WINDOW)
				const receipt = await landed(k, proven)

				const { effect, published } = await signerS1In(request.core.token, receipt.txHash)
				const body = await checkValidity(request)
				expect([published.requiredNullifiers, published.siloedNoteHashes]).toEqual([body.requiredNullifiers, body.siloedNoteHashes])
				// The one unlisted note is the handshake registry's: every delivery to `to` goes through the token's
				// `delivery()`, a non-interactive handshake that reuses the pair's, so the first slot opens it and the other
				// seven reuse it. Change goes back through `self_delivery`, under an address-derived secret, and opens none.
				// The S1 lists the token's notes only.
				await expectListedHeldOnce(published, effect, 1)
			})
		},
	)
})
