/**
 * The widest screened send, on the experimental stack's signer: its own file and job, since its setup (43 bridged notes
 * and 15 claims) outlasts every other policy case together. The stack's devices simulate their Aztec proofs, but the 43
 * pool spends prove for real, one at a time: under Bun, pool-client proves on the calling thread.
 */
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { SPEND_WINDOW } from "@pp/bridge-spec"
import { checkValidity } from "@pp/tee-policy/validity"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { exitKit } from "./support/exit-kit"
import { claimBridgedWithS1, type claimedWithS1, type PolicySigner, suiteSigner } from "./support/policy-kit"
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

// The case took 436 to 502 s on CI's runner, half of it in pool proofs; one runner took 1.45 times as long, which
// projects to about 730 s.
const CASE_TIMEOUT_MS = 900_000

describe("the policy signer, out of process, at the widest send", () => {
	it.skipIf(!k.m.bridge.signer)(
		"TP1 labels: one transfer_private_labels of eight labels holding 43 notes, the most one send packs, to an account never paid before, lands with the signer's S1, which lists its spends and outputs and expires it SPEND_WINDOW after the S1's anchor",
		async () => {
			await k.timed("TP1 labels", async () => {
				// The nullifier rule's ceiling at eight labels, with each part's change and the recipient's handshake.
				const counts = [6, 6, 6, 6, 6, 6, 6, 1]
				// Each label's bridges and claims timed apart, the first to a fresh account and the rest to it.
				const labels = await k.timed("TP1 labels setup", async () => {
					const claimed: Awaited<ReturnType<typeof claimedWithS1>>[] = []
					for (const [i, n] of counts.entries()) {
						const at = `TP1 label ${i + 1} of ${counts.length}, ${n} notes`
						const bridged = await k.timed(`${at}: bridges`, () => k.bridged(100n, Array(n).fill(10n), claimed[0]?.holder))
						claimed.push(await k.timed(`${at}: claims`, () => claimBridgedWithS1(k, signer, bridged)))
					}
					return claimed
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
		CASE_TIMEOUT_MS,
	)
})
