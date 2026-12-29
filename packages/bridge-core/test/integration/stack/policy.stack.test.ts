import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { computeNoteHashNonce, computeUniqueNoteHash } from "@aztec-labs/stdlib/hash"
import { Capsule, ExecutionPayload, type TxHash } from "@aztec-labs/stdlib/tx"
import { SPEND_WINDOW } from "@pp/bridge-spec"
import { claimNullifier } from "@pp/bridge-spec/aztec"
import { siloedNullifier } from "@pp/bridge-spec/aztec/notes"
import type { SettleRequestV2, ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import { s1Signer } from "@pp/tee-policy/s1"
import { checkValidity } from "@pp/tee-policy/validity"
import { DEV_ENCLAVE_KEY } from "@pp/tee-signer"
import { privateKeyToAccount } from "viem/accounts"
import { createAztecNodeDebugClient } from "@aztec-labs/stdlib/interfaces/client"
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest"
import { STACK_X_PAGE_ORIGIN } from "../../../scripts/stack-x"
import { receiptFor } from "../../../src/chain/tx-effect"
import type { ClaimDraft } from "../../../src/client/claim"
import { type Cosign, type PolicyExitCosigner, settleData } from "../../../src/client/exits-chain"
import type { ExitPin } from "../../../src/client/exits"
import { bridgeNode } from "../../../src/client/node-transport"
import { httpSigner, PolicySignerRefused, policyExitCosigner, type SignerTransport } from "../../../src/client/policy-signer"
import { s1In, settlePublicParts, settleRequestFor } from "../../../src/client/settle-request"
import { readTeePin, teePinInputOf } from "../../../src/client/tee-pin"
import {
	aspTrustOf,
	claimsValidityRequest,
	claimsWithS1,
	claimsAnchor,
	S1AnchorStale,
	VALIDITY_ANCHOR_SLOT,
	VALIDITY_PAYLOAD_SLOT,
	type ValidityLink,
	validityLinkOf,
	verifiedAspRecord,
	withS1Anchor,
} from "../../../src/client/validity-request"
import { rollupEndpointsOf } from "../../../src/generation-bindings"
import { withOneOutputSeed } from "../../../src/output-seed"
import { labelBalance, publicBalance, seedOf, send, sender } from "./support/actors"
import { exitKit, freshPayee, oneTransaction } from "./support/exit-kit"
import {
	claimedWithS1,
	exitS1Signer,
	linkOn,
	payerRecordingFinalized,
	idleWithFreshProof,
	provenCheckpointAt,
	type PolicySigner,
	policySigner,
	ragequitRequestOf,
	ragequitWithS1,
	ragequitWithoutS1,
	readyFor,
	rediscovered,
	suiteSigner,
	ticketsOf,
	withoutS1,
} from "./support/policy-kit"
import {
	holdsLabels,
	lacksLabel,
	landed,
	provenWithS1,
	recordPath,
	screenedExit,
	screenedLabelsTransfer,
	screenedTransfer,
	signedAspRecord,
	simulatedTransfer,
} from "./support/screened-kit"

const k = exitKit("policy")
let signer: PolicySigner

beforeAll(async () => {
	signer = await suiteSigner(k.m)
})

afterAll(async () => {
	await signer?.close()
})

/** Each request's co-signature from the policy signer. */
async function cosignEach(requests: readonly SettleRequestV2[]): Promise<Cosign[]> {
	const cosigns: Cosign[] = []
	for (const [i, req] of requests.entries()) {
		const answer = await signer.cosignSettleOnceFinal(req)
		if (!answer.ok) throw new Error(`the policy signer refused ticket ${i}: ${answer.error}`)
		cosigns.push(answer.result)
	}
	return cosigns
}

/**
 * The S1 `tx` published, read back from the chain: signed by the suite's signer, listing exactly `drafts`' hub-siloed
 * claim nullifiers, in claim order and each spent by `tx`, and every note hash `tx` wrote, in order.
 */
async function expectClaimsPublished(link: ValidityLink, holder: AztecAddress, drafts: readonly ClaimDraft[], tx: TxHash) {
	const { effect, published } = await signerS1In(link.core.token, tx)
	const claimed = await Promise.all(
		drafts.map(async (d) => {
			const inner = await claimNullifier(link.core.hub, d.messageKey, d.claimSalt, holder.toString())
			return new Fr(await siloedNullifier({ contract: inner.contractAddress, nullifier: inner.nullifier.toBigInt() })).toString()
		}),
	)
	expect(new Set(claimed).size).toBe(drafts.length)
	expect(published.requiredNullifiers).toEqual(claimed)
	await expectEffectListed(published, effect)
}

/** The S1 `tx` published under `token`, read back from the chain, once it is known to be the suite signer's. */
async function signerS1In(token: string, tx: TxHash) {
	const effect = (await receiptFor(bridgeNode(k.m.aztecNode), tx))?.txEffect
	if (!effect) throw new Error(`the node has no effect for transaction ${tx}`)
	const published = await s1In(effect, token as `0x${string}`)
	const signedBy = s1Signer(published)?.address.toLowerCase()
	expect(signedBy).toBe(signer.address.toLowerCase())
	expect(signedBy).not.toBe(privateKeyToAccount(DEV_ENCLAVE_KEY).address.toLowerCase())
	return { effect, published }
}

type Published = Awaited<ReturnType<typeof signerS1In>>

/** Each nullifier the S1 requires is spent by its transaction, and its note hashes are exactly the transaction's. */
async function expectEffectListed(published: Published["published"], effect: Published["effect"]) {
	const spent = new Set(effect.nullifiers.map((n) => n.toString()))
	for (const n of published.requiredNullifiers) expect(spent.has(n)).toBe(true)
	// The transaction's j-th note hash is the S1's j-th siloed note hash under the j-th nonce.
	expect(published.siloedNoteHashes).toHaveLength(effect.noteHashes.length)
	const unique = await Promise.all(
		published.siloedNoteHashes.map(async (h, j) =>
			(await computeUniqueNoteHash(await computeNoteHashNonce(effect.nullifiers[0]!, j), Fr.fromHexString(h))).toString(),
		),
	)
	expect(unique).toEqual(effect.noteHashes.map((h) => h.toString()))
}

/**
 * Each nullifier the S1 requires is spent by its transaction, and each note hash it lists is held at exactly one index
 * of the transaction's, beside `others` note hashes it does not list.
 */
async function expectListedHeldOnce(published: Published["published"], effect: Published["effect"], others: number) {
	const spent = new Set(effect.nullifiers.map((n) => n.toString()))
	for (const n of published.requiredNullifiers) expect(spent.has(n)).toBe(true)
	const first = effect.nullifiers[0]!
	for (const h of published.siloedNoteHashes) {
		const held = await Promise.all(
			effect.noteHashes.map(async (n, j) =>
				(await computeUniqueNoteHash(await computeNoteHashNonce(first, j), Fr.fromHexString(h))).equals(n),
			),
		)
		expect(held.filter(Boolean)).toHaveLength(1)
	}
	expect(effect.noteHashes).toHaveLength(published.siloedNoteHashes.length + others)
}

type Ticket = Awaited<ReturnType<typeof ticketsOf>>[number]
type Claimed = Awaited<ReturnType<typeof claimedWithS1>>

/** Settles `ticket` on L1 with the suite signer's S2 over the S1 its transaction published, from `client`'s view. */
async function settledOnS2(client: Claimed["client"], ticket: Ticket) {
	const c = await k.settleContext()
	await k.until(client, ticket, "ready")
	const proof = (await k.witness(ticket))!
	const req = await settleRequestFor(c, ticket, proof.at)
	expect(await exitS1Signer(req)).toEqual({ address: signer.address.toLowerCase(), dev: false })
	const [cosign] = await cosignEach([req])
	const l1 = await sender(k.m)
	const data = settleData(ticket, proof, cosign!)
	const hash = await l1.sendTransaction({ account: l1.account!, chain: l1.chain, to: c.deployment.portal, data })
	expect((await k.chain.waitForTransactionReceipt({ hash })).status).toBe("success")
	expect(await client.exitStatus(ticket)).toBe("settled")
}

/** The fields of `payload`'s S1 capsule: the signed S1 it publishes. */
const s1CapsuleOf = (payload: ExecutionPayload) =>
	payload.capsules.find((c) => c.storageSlot.equals(VALIDITY_PAYLOAD_SLOT))?.data.map((f) => f.toString())

/** `payload` with its S1 anchor hint one block earlier than the block its S1 names, which no archive proves. */
function anchorHintOneBlockEarlier(payload: ExecutionPayload): ExecutionPayload {
	const capsules = payload.capsules.map((c) =>
		c.storageSlot.equals(VALIDITY_ANCHOR_SLOT)
			? new Capsule(c.contractAddress, c.storageSlot, [new Fr(c.data[0]!.toBigInt() - 1n)])
			: c,
	)
	return new ExecutionPayload(payload.calls, payload.authWitnesses, capsules, payload.extraHashedArgs, payload.feePayer)
}

describe("the policy signer, out of process", () => {
	it("TP1 claims: two bridged notes claimed in one transaction publish the signer's sealed S1, which lists exactly the transaction's claim nullifiers and notes", async () => {
		await k.timed("TP1", async () => {
			const { holder, link, txs } = await claimedWithS1(k, signer, 100n, [40n, 30n])
			expect(txs).toHaveLength(1)
			await expectClaimsPublished(link, holder.address, txs[0]!.drafts, txs[0]!.receipt.txHash)
		})
	})
	it.skipIf(!k.m.bridge.signer)(
		"AP1 claims a page sends, anchored behind the tip and sealed by the page to the stack's signer through its front: a send whose S1 anchor the transaction cannot prove fails once in plain words, and the repeat at that anchor and seed asks the enclave for the same body and lands every output",
		async () => {
			await k.timed("AP1", async () => {
				const { client, session, holder, receipts } = await k.bridged(100n, [40n, 30n])
				const node = bridgeNode(k.m.aztecNode)
				const endpoints = await rollupEndpointsOf(node)
				const link = await validityLinkOf({ manifest: k.m, rollupVersion: endpoints.rollupVersion, reader: k.chain, node })
				const key = await readTeePin(teePinInputOf(k.m, endpoints)!, signer.address)
				if (!key.ok) throw new Error(`the signer's pin reads ${key.refusal}`)
				const token = AztecAddress.fromStringUnsafe(k.m.bridge.token)
				const seed = Fr.random()
				const claims = withOneOutputSeed(
					oneTransaction(await Promise.all(receipts.map((r) => client.claimPayload(session, r)))),
					token,
					seed,
				)
				const drafts = await Promise.all(receipts.map((r) => client.claimInput(session, r)))
				const front = httpSigner(k.m.bridge.signer!.url, { origin: STACK_X_PAGE_ORIGIN })
				const asked: string[] = []
				const counted: SignerTransport = async (payload) => {
					asked.push(JSON.parse(payload).method)
					return front(payload)
				}
				const anchor = await claimsAnchor(node, link, drafts)
				const o = { node, reader: k.chain, link, signer: counted, encKey: key.encKey, token, claims, drafts, seed, anchor }
				const first = await claimsWithS1({ ...o, recipient: holder.address })
				await expect(withS1Anchor(() => send(k.dev(), holder.address, anchorHintOneBlockEarlier(first)))).rejects.toBeInstanceOf(
					S1AnchorStale,
				)
				expect(asked).toEqual(["encrypted"])
				// The same body, whose repeat the enclave's memo answers without counting it again (TP6).
				const repeat = await claimsWithS1({ ...o, recipient: holder.address })
				expect(s1CapsuleOf(repeat)).toEqual(s1CapsuleOf(first))
				const receipt = await withS1Anchor(() => send(k.dev(), holder.address, repeat))
				// The repeat spent every claim, so the failed send spent none of them: it landed nothing.
				await expectClaimsPublished(link, holder.address, drafts, receipt.txHash)
			})
		},
	)
	it.skipIf(!k.m.bridge.signer)(
		"AP2 the experimental generation's enclave registry holds the stack's signer and has not registered the dev enclave key",
		async () => {
			await k.timed("AP2", async () => {
				const pin = teePinInputOf(k.m, await rollupEndpointsOf(bridgeNode(k.m.aztecNode)))!
				expect((await readTeePin(pin, signer.address)).ok).toBe(true)
				const dev = privateKeyToAccount(DEV_ENCLAVE_KEY).address
				expect(await readTeePin(pin, dev)).toEqual({ ok: false, refusal: "TEE_NOT_REGISTERED" })
			})
		},
	)
	it.skipIf(!k.m.bridge.signer)(
		"TP1 transfer: a screened transfer of a claimed label, under the bot's record, lands with the signer's S1, which lists its spend and notes and expires it SPEND_WINDOW after the S1's anchor",
		async () => {
			await k.timed("TP1 transfer", async () => {
				const { holder, label, notes } = await claimedWithS1(k, signer, 100n, [40n])
				const t = await screenedTransfer(k, { holder, notes, label, amount: 10n })
				// The one 40 note pays the holder 10 and returns 30 in change, both under its label.
				const held = (n: { label: Fr; value: bigint }) => [n.label.toBigInt(), n.value]
				expect(t.spends.map(held)).toEqual([[label, 40n]])
				expect(t.outputs.map(held).sort()).toEqual([
					[label, 10n],
					[label, 30n],
				])
				for (const o of t.outputs) expect(o.owner.equals(holder.address)).toBe(true)
				const { request, proven } = await provenWithS1(k, signer, t)
				expect(proven.tx.data.expirationTimestamp).toBe(request.anchor.globalVariables.timestamp + SPEND_WINDOW)
				const receipt = await landed(k, proven)

				const { effect, published } = await signerS1In(request.core.token, receipt.txHash)
				const body = await checkValidity(request)
				expect([published.requiredNullifiers, published.siloedNoteHashes, published.exitMessageHashes]).toEqual([
					body.requiredNullifiers,
					body.siloedNoteHashes,
					[],
				])
				// The holder's first delivery to itself runs a handshake, whose note is the one the S1 does not list.
				await expectListedHeldOnce(published, effect, 1)
				const after = (await rediscovered(k.dev(), holder)).filter((s) => s.note.label.toBigInt() === label)
				expect(after.map((s) => [s.note.value, s.t0.equals(receipt.txHash)]).sort()).toEqual([
					[10n, true],
					[30n, true],
				])

				// A second delivery to the same holder makes no handshake, and spends a note a screened S1 listed.
				const again = await provenWithS1(k, signer, await screenedTransfer(k, { holder, notes: after, label, amount: 5n }))
				const second = await signerS1In(again.request.core.token, (await landed(k, again.proven)).txHash)
				await expectListedHeldOnce(second.published, second.effect, 0)
			})
		},
	)
	it.skipIf(!k.m.bridge.signer)(
		"TP1 pair: an exit_private_pair of two labels lands with the signer's S1, which lists its one message for the parts' sum, and settles on its S2",
		async () => {
			await k.timed("TP1 pair", async () => {
				const a = await claimedWithS1(k, signer, 100n, [40n])
				const b = await claimedWithS1(k, signer, 100n, [20n], a.holder)
				const payee = freshPayee()
				const parts = [
					{ label: a.label, amount: 25n },
					{ label: b.label, amount: 10n },
				] as const
				const t = await screenedExit(k, { holder: a.holder, notes: [...a.notes, ...b.notes], payee, parts })
				const { request, proven } = await provenWithS1(k, signer, t)
				expect(proven.tx.data.expirationTimestamp).toBe(request.anchor.globalVariables.timestamp + SPEND_WINDOW)
				const receipt = await landed(k, proven)

				const { effect, published } = await signerS1In(request.core.token, receipt.txHash)
				expect(published.exitMessageHashes).toEqual((await checkValidity(request)).exitMessageHashes)
				expect(published.exitMessageHashes).toHaveLength(1)
				await expectListedHeldOnce(published, effect, 0)
				const [ticket] = await ticketsOf(k, receipt.txHash, payee, 1)
				await settledOnS2(a.client, ticket!)
				expect(await k.balanceOf(payee)).toBe(35n)
			})
		},
	)
	it.skipIf(!k.m.bridge.signer)(
		"TP1 labels: one transfer_private_labels of eight labels holding 43 notes, the most one send packs, to an account never paid before, lands with the signer's S1, which lists its spends and outputs and expires it SPEND_WINDOW after the S1's anchor",
		async () => {
			await k.timed("TP1 labels", async () => {
				// The nullifier rule's ceiling at eight labels, each change note and both handshakes included.
				const counts = [6, 6, 6, 6, 6, 6, 6, 1]
				const first = await claimedWithS1(k, signer, 100n, Array(counts[0]).fill(10n))
				const labels = [first]
				for (const n of counts.slice(1)) labels.push(await claimedWithS1(k, signer, 100n, Array(n).fill(10n), first.holder))
				const parts = labels.map((c) => ({ label: c.label, amount: c.notes.reduce((sum, n) => sum + n.note.value, 0n) - 5n }))
				const to = await AztecAddress.random()
				const notes = labels.flatMap((c) => c.notes)
				const t = await screenedLabelsTransfer(k, { holder: first.holder, notes, to, parts })
				expect([t.spends.length, t.outputs.length]).toEqual([43, 16])
				const { request, proven } = await provenWithS1(k, signer, t)
				expect(proven.tx.data.expirationTimestamp).toBe(request.anchor.globalVariables.timestamp + SPEND_WINDOW)
				const receipt = await landed(k, proven)

				const { effect, published } = await signerS1In(request.core.token, receipt.txHash)
				const body = await checkValidity(request)
				expect([published.requiredNullifiers, published.siloedNoteHashes]).toEqual([body.requiredNullifiers, body.siloedNoteHashes])
				// The first delivery to `to` and the holder's first to itself each run a handshake the S1 does not list.
				await expectListedHeldOnce(published, effect, 2)
			})
		},
	)
	it.skipIf(!k.m.bridge.signer)(
		"TP2 a de-listed label: the token refuses its transfer, the signer refuses S1 under the record without it, and its ragequit settles on the signer's S1 and S2",
		async () => {
			await k.timed("TP2", async () => {
				const { client, holder, label, notes } = await claimedWithS1(k, signer, 100n, [40n])
				const trust = aspTrustOf((await linkOn(k)).link)
				const listed = await signedAspRecord(k.m, holdsLabels(k.m, k.dev(), trust, [label]))
				const path = recordPath(listed, label)
				await seedOf(k.m).revokeLabel(label)
				const delisted = await signedAspRecord(k.m, lacksLabel(k.m, k.dev(), trust, label, listed.signed.record.root))
				await expect(simulatedTransfer(k, { holder, label, amount: 10n, path })).rejects.toThrow(/NotMember/)

				const payee = freshPayee()
				const { request } = await ragequitRequestOf(k, { holder, notes, payee, parts: [{ label, amount: 40n }] })
				const { liveness } = verifiedAspRecord(delisted, trust, request.anchor.globalVariables.timestamp)
				const member = { label: new Fr(label), path: { ...path, siblings: path.siblings.map((x) => new Fr(x)) } }
				// Built by hand: the client's builder refuses it first, with ASP_PATH_MISSING, for a record that holds no path.
				const twin: ValidityRequestV1 = {
					...request,
					kind: "screened",
					exits: request.exits.map((e) => ({ ...e, kind: "screened" })),
					asp: { liveness, members: [member] },
				}
				expect(await signer.signValidity(twin)).toEqual({ ok: false, error: "S1_ASP_NOT_MEMBER" })

				const { tickets } = await ragequitWithS1(k, signer, { holder, notes, label, payee, amounts: [40n] })
				await settledOnS2(client, tickets[0]!)
				expect(await k.balanceOf(payee)).toBe(40n)
			})
		},
	)
	it.skipIf(!k.m.bridge.signer)(
		"TR6 an unshield lands, and its public exit is refused by the client and the policy signer, while the registry holds no dev key to co-sign it; the unshield's change, which no S1 covers, is refused by the client and the policy signer",
		async () => {
			await k.timed("TR6", async () => {
				const { client, holder, label } = await claimedWithS1(k, signer, 100n, [40n])
				const dev = k.dev()
				const unshield = await k.unshield(holder, label, 25n)
				expect(await labelBalance(dev, holder.address, label)).toBe(15n)
				expect(await publicBalance(dev, holder.address)).toBe(25n)
				const payee = freshPayee()
				const burn = await send(dev, holder.address, await client.exitPublicPayload({ payee, amount: 25n }))
				expect(await publicBalance(dev, holder.address)).toBe(0n)
				const [ticket, ...rest] = await client.exitTickets({ payee })
				expect(rest).toEqual([])
				expect(ticket).toMatchObject({ kind: "public", payee, amount: 25n, l2TxHash: burn.txHash.toString() })
				await k.until(client, ticket!, "ready")

				const c = await k.settleContext()
				const { at } = (await k.witness(ticket!))!
				await expect(settleRequestFor(c, ticket!, at)).rejects.toMatchObject({ code: "S1_MISSING" })
				const { effect: _, teeRegistry: __, ...parts } = await settlePublicParts(c, ticket!, at)
				expect(await signer.cosignSettleOnceFinal(withoutS1(parts))).toEqual({ ok: false, error: "S2_S1_MISSING" })
				// The dev key co-signs without the policy, and this generation's registry does not hold it.
				await expect(k.client().settle(ticket!, await sender(k.m))).rejects.toMatchObject({
					code: "SIMULATION_REVERTED",
					revert: "UnregisteredSigner",
				})
				expect(await k.balanceOf(payee)).toBe(0n)
				expect(await client.exitStatus(ticket!)).toBe("ready")

				// The change keeps the label, but the unshield that made it published no S1.
				const change = (await rediscovered(dev, holder)).filter((s) => s.t0.equals(unshield.txHash))
				expect(change.map((s) => [s.note.label.toBigInt(), s.note.value])).toEqual([[label, 15n]])
				const exitChange = { holder, notes: change, payee: freshPayee(), parts: [{ label, amount: 15n }] }
				await expect(ragequitRequestOf(k, exitChange)).rejects.toMatchObject({ code: "S1_INVALID" })
				// A client that skips that check sends the same ragequit, on an honest ragequit's link proof and anchor.
				const other = await claimedWithS1(k, signer, 100n, [10n], holder)
				const { request: base } = await ragequitRequestOf(k, {
					holder,
					notes: other.notes,
					payee: freshPayee(),
					parts: [{ label: other.label, amount: 10n }],
				})
				const unchecked = await ragequitWithoutS1(k, base, exitChange)
				// Balanced per label with no change, so with an S1 it would pass conservation, which tee-policy keeps private.
				expect(unchecked.spends.map((s) => [s.label.toBigInt(), s.value])).toEqual(
					unchecked.exits.flatMap((e) => e.parts.map((p) => [p.label.toBigInt(), p.amount])),
				)
				expect(unchecked.outputs).toEqual([])
				expect(await signer.signValidity(unchecked)).toEqual({ ok: false, error: "S1_INPUT_S1_MISSING" })
			})
		},
	)

	it("TP3 an honest exit that published no S1 is refused S2 by the policy signer, and nothing settles", async () => {
		await k.timed("TP3", async () => {
			const { client, holder, label } = await claimedWithS1(k, signer, 100n, [40n])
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
			// Each ragequit spends a note of its own, created before the transaction.
			const { client, holder, label, notes } = await claimedWithS1(k, signer, 100n, [10n, 10n])
			const payee = freshPayee()
			const c = await k.settleContext()
			const { tickets } = await ragequitWithS1(k, signer, { holder, notes, label, payee, amounts: [10n, 10n] })
			for (const t of tickets) await k.until(client, t, "ready")
			const proofs = await Promise.all(tickets.map(async (t) => (await k.witness(t))!))
			const requests = await Promise.all(tickets.map((t, i) => settleRequestFor(c, t, proofs[i]!.at)))
			const s1By = { address: signer.address.toLowerCase(), dev: false }
			for (const req of requests) expect(await exitS1Signer(req)).toEqual(s1By)
			const cosigns = await cosignEach(requests)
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

	it("TP5 a label swap, and a ragequit under a label other than its input's, are refused S1 before any signature", async ({
		onTestFinished,
	}) => {
		await k.timed("TP5", async () => {
			// One signature: if either refusal spent it, the honest request after them would be refused instead.
			const starting = policySigner(k.m, { signatureLimit: 1 })
			// Registered before the first await, so a timeout while it starts still closes it once it is up.
			onTestFinished(async () => (await starting.catch(() => undefined))?.close())
			const capped = await starting
			const a = await claimedWithS1(k, signer, 100n, [40n])
			const b = await claimedWithS1(k, signer, 100n, [30n], a.holder)
			expect(b.label).not.toBe(a.label)
			const { request } = await ragequitRequestOf(k, {
				holder: a.holder,
				notes: [...a.notes, ...b.notes],
				payee: freshPayee(),
				parts: [
					{ label: a.label, amount: 10n },
					{ label: b.label, amount: 10n },
				],
			})
			// Each change keeps its own label, so every label balances: 40 = 10 + 30 and 30 = 10 + 20.
			expect(request.outputs.map((o) => [o.label.toBigInt(), o.value]).sort()).toEqual(
				[
					[a.label, 30n],
					[b.label, 20n],
				].sort(),
			)
			const other = (label: Fr) => new Fr(label.toBigInt() === a.label ? b.label : a.label)
			const [first, ...rest] = request.exits
			const mislabelled = {
				...request,
				exits: [{ ...first!, parts: first!.parts.map((p) => ({ ...p, label: other(p.label) })) }, ...rest],
			}
			const swapped = { ...request, outputs: request.outputs.map((o) => ({ ...o, label: other(o.label) })) }
			// Both still sum to 70 across labels; only per-label conservation tells them apart.
			expect(await capped.signValidity(mislabelled)).toEqual({ ok: false, error: "S1_UNBALANCED" })
			expect(await capped.signValidity(swapped)).toEqual({ ok: false, error: "S1_UNBALANCED" })
			expect((await capped.signValidity(request)).ok).toBe(true)
		})
	})
	it("TP6 a zero-input request is refused S1, and a repeated or replayed request spends no budget", async ({ onTestFinished }) => {
		await k.timed("TP6", async () => {
			// Two signatures: the third distinct body ends the key, so the second's success shows what came before it spent.
			const starting = policySigner(k.m, { signatureLimit: 2 })
			// Registered before the first await, so a timeout while it starts still closes it once it is up.
			onTestFinished(async () => (await starting.catch(() => undefined))?.close())
			const capped = await starting
			const { client, session, holder, receipts } = await k.bridged(100n, [40n])
			const node = bridgeNode(k.m.aztecNode)
			const { rollupVersion } = await rollupEndpointsOf(node)
			const link = await validityLinkOf({ manifest: k.m, rollupVersion, reader: k.chain, node })
			const drafts = [await client.claimInput(session, receipts[0]!)]
			const anchor = (await k.dev().node.getBlockData("latest"))!.header
			// One claim under three seeds: three bodies the policy signs, each minting other randomness.
			const [a, b, c] = await Promise.all(
				[0, 1, 2].map(() => claimsValidityRequest(node, link, drafts, { recipient: holder.address, seed: Fr.random(), anchor })),
			)

			expect(await capped.signValidity({ ...a!, claims: [] })).toEqual({ ok: false, error: "S1_KIND_PARTS" })
			const sendA = await capped.sealValidity(a!)
			const first = await sendA()
			expect(first.ok).toBe(true)
			expect(await sendA()).toEqual(first)
			expect(await capped.signValidity(a!)).toEqual(first)
			const second = await capped.signValidity(b!)
			expect(second.ok).toBe(true)
			expect(second).not.toEqual(first)
			expect(await capped.signValidity(c!)).toEqual({ ok: false, error: "UNAVAILABLE" })
		})
	})
	it.skipIf(!k.m.bridge.signer)(
		"TP8 the client's own settle of a policy-signed ragequit, right after a proof L1 has not finalized, asks the policy signer once, for the archive L1 has finalized, and the portal pays",
		async () => {
			await k.timed("TP8", async () => {
				const { client, holder, label, notes } = await claimedWithS1(k, signer, 100n, [30n])
				const payee = freshPayee()
				const { tickets } = await ragequitWithS1(k, signer, { holder, notes, label, payee, amounts: [30n] })
				expect(tickets).toHaveLength(1)
				const ticket = tickets[0]!
				await k.until(client, ticket, "ready")

				const c = await k.settleContext()
				const http = httpSigner(k.m.bridge.signer!.url, { origin: STACK_X_PAGE_ORIGIN })
				// Every request that reaches the signer's front, by method.
				const sent: string[] = []
				const front: SignerTransport = async (payload) => {
					sent.push(JSON.parse(payload).method)
					return http(payload)
				}
				// Every settle request the client built, and the header it was given to build it at.
				const built: { req: SettleRequestV2; at: ExitPin }[] = []
				const policy = policyExitCosigner(front, async (t, at) => {
					const req = await settleRequestFor(c, t, at)
					built.push({ req, at })
					return req
				})
				// Calls started, and each call's outcome: "signed", or the code the signer or its host refused it with.
				let calls = 0
				const asked: string[] = []
				const counted: PolicyExitCosigner = {
					async cosignTicket(t, at) {
						calls++
						try {
							const cosign = await policy.cosignTicket(t, at)
							asked.push("signed")
							return cosign
						} catch (e) {
							asked.push(e instanceof PolicySignerRefused ? e.code : "threw")
							throw e
						}
					},
				}
				// The payer's only co-signer is the counted policy one; the dev key is not on this registry (AP2).
				const { payer, served, record } = payerRecordingFinalized(k.m, counted)
				await readyFor(k.m, payer, ticket)
				await idleWithFreshProof(k.m)
				record()
				const tx = await payer.settle(ticket, await sender(k.m))
				expect({ calls, asked, sent }).toEqual({ calls: 1, asked: ["signed"], sent: ["cosignSettle"] })
				// The request was built at a header the payer's reader was answered for L1's finalized tag during this settle,
				// and names the checkpoint proven there: the archive the signer's host checks, not the newest proof's.
				expect(built).toHaveLength(1)
				const [{ req, at }] = built as [(typeof built)[number]]
				expect(served).toContainEqual(at)
				expect(req.checkpointNumber).toBe(await provenCheckpointAt(k.m, at.number))
				expect(await k.balanceOf(payee)).toBe(30n)
				expect(await client.exitStatus(ticket)).toBe("settled")

				// A settled exit is answered from the chain: no co-signature is asked for, and nothing pays twice.
				const before = { calls, asked: [...asked], sent: [...sent] }
				expect(await payer.settle(ticket, await sender(k.m))).toBe(tx)
				expect({ calls, asked, sent }).toEqual(before)
				expect(await k.balanceOf(payee)).toBe(30n)
			})
		},
	)

	// Last: the clock warp cannot be undone, and a stack this run did not boot keeps someone else's clock.
	it.skipIf(!k.m.bridge.signer || !inject("stackBooted"))(
		"TP7 a screened transfer proved with the signer's S1 and sent after its expiry is refused by the node, and its note stays unspent",
		async () => {
			await k.timed("TP7", async () => {
				const { holder, label, notes } = await claimedWithS1(k, signer, 100n, [40n])
				const t = await screenedTransfer(k, { holder, notes, label, amount: 10n })
				const { request, proven } = await provenWithS1(k, signer, t)
				const expiry = request.anchor.globalVariables.timestamp + SPEND_WINDOW
				expect(proven.tx.data.expirationTimestamp).toBe(expiry)
				await createAztecNodeDebugClient(k.m.aztecNode).warpL2TimeAtLeastTo(Number(expiry) + 1)
				await expect(k.dev().node.sendTx(proven.tx)).rejects.toThrow(/Invalid expiration timestamp/)
				expect(await labelBalance(k.dev(), holder.address, label)).toBe(40n)
			})
		},
	)
})
