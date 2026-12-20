// Payment requests between devices: the recipient's PXE must find a note a stranger completed in public,
// and the payer's private step must meet the opening at its anchor. TXE shares one PXE and anchors at the
// latest block, so neither shows there.
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import type { Contract, ContractFunctionInteraction } from "@aztec-labs/aztec.js/contracts"
import { TxExecutionResult } from "@aztec-labs/aztec.js/tx"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import { BIRTH_SIDE } from "@pp/bridge-spec"
import {
	requestKeyHash,
	siloedRequestCompletion,
	siloedRequestEphemeralNullifier,
	siloedRequestSealedValidity,
} from "@pp/bridge-spec/birth"
import { noteCommitment } from "@pp/bridge-spec/note-commitment"
import {
	actorAccount,
	actorAddress,
	connectL2,
	connectPeer,
	createActor,
	freshActorSecret,
	type L2Base,
	settled,
} from "@pp/bridge-core/sandbox"
import { beforeAll, describe, expect, inject, test } from "vitest"
import { labelledTokenArtifact } from "../../src/index"
import { nullifiersOf } from "./births"
import { land, prove } from "./internals"
import { deployRegistry, type Registry, tree } from "./registry"
import { openRequest, payRequest, requestCodes, requestLabelOf, requestPaid } from "./requests"
import {
	attach,
	type Deployed,
	type Device,
	deployStage,
	labels,
	publicBalance,
	publicNoteLabels,
	publicNoteValues,
	seeded,
	sendOpts,
} from "./token"

const L = 0x1abe1n
const LIVE = tree([L])
const nodeUrl = inject("nodeUrl")

type Holder = Device & { stub: Contract; token: Contract }

let base: L2Base
let deployed: Deployed
let registry: Registry
let recipient: Holder
let payer: Holder
let rival: Holder
const recipientSecret = freshActorSecret()
const intakeSecret = freshActorSecret()
let intake: AztecAddress
/** Every note a payment completed for the recipient, as `[label, amount]`. */
const paidNotes: [bigint, bigint][] = []

async function holder(peer: { wallet: Wallet; fee: Record<string, unknown> }, secret = freshActorSecret()): Promise<Holder> {
	const actor = await createActor(peer.wallet, base.node, peer.fee, secret)
	const d = { wallet: peer.wallet, from: actor.address, fee: peer.fee }
	return { ...d, ...(await attach(d, deployed)) }
}

const heartbeat = (birth = 0n) => registry.post(LIVE.root, birth)
const seed = (call: ContractFunctionInteraction) => seeded(call, deployed.token.address)

/** `h` holds `amount` publicly, unshielded from a pool note. */
async function fund(h: Holder, amount: bigint) {
	await seed(h.stub.methods.mint(deployed.token.address, h.from, amount, L)).send(sendOpts(h) as never)
	await heartbeat()
	await seed(h.token.methods.unshield(amount, L, LIVE.path(L, 0n))).send(sendOpts(h) as never)
	await settled(
		() => publicBalance(h.token, h.from),
		(v) => v === amount,
		"the public balance",
	)
}

/** Resolves once the recipient's device holds exactly the notes paid so far. */
const recipientSees = () =>
	settled(
		() => publicNoteLabels(recipient.token, recipient.from),
		(v) => v.length === paidNotes.length,
		`the recipient's ${paidNotes.length} request notes`,
	)

const sorted = (rows: [bigint, bigint][]) => [...rows].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))

const paymentsOf = async (commitment: bigint) =>
	(await requestPaid(base.node, deployed.token.address)).filter((p) => p.commitment === commitment)

beforeAll(async () => {
	base = await connectL2(nodeUrl)
	const admin = { wallet: base.wallet, from: base.relayer, fee: base.fee }
	registry = await deployRegistry(admin, base.node)
	deployed = await deployStage(admin, registry.address)
	intake = await actorAddress(base.wallet, intakeSecret)
	await registry.setIntake(intake)
	recipient = await holder(await connectPeer(nodeUrl), recipientSecret)
	const payers = await connectPeer(nodeUrl)
	payer = await holder(payers)
	rival = await holder(payers)
	await fund(payer, 50n)
	await fund(rival, 20n)
})

describe("requests", () => {
	test("a request opened on one device, which sends the intake nothing, and paid from another's public balance lands under the label the intake derives", async () => {
		const opened = await openRequest(recipient, base.node)
		const code = opened.request
		// The opening read back on the recipient's own device recomputes the commitment for the recipient alone.
		const commitmentFor = (owner: AztecAddress) =>
			noteCommitment({ owner: owner.toBigInt(), label: code.label, randomness: code.randomness })
		expect(await commitmentFor(recipient.from)).toBe(code.commitment)
		expect(await commitmentFor(payer.from)).not.toBe(code.commitment)
		const openBlock = Number(opened.receipt.blockNumber)
		expect(opened.proven.anchorBlock).toBeLessThan(openBlock)
		const token = deployed.token.address
		const keyHash = requestKeyHash({ key: code.key })
		const validity = await siloedRequestSealedValidity({ token, commitment: code.commitment, keyHash, intake, ephX: code.ephX })
		const ephemeral = await siloedRequestEphemeralNullifier({ token, ephX: code.ephX })
		const opening = await nullifiersOf(base.node, opened.receipt.txHash)
		expect([opening.includes(validity), opening.includes(ephemeral)]).toEqual([true, false])

		// A device holding only the intake's keys finds nothing from the opening.
		const desk = await connectPeer(nodeUrl)
		const { address } = await actorAccount(desk.wallet, intakeSecret)
		await desk.wallet.registerContract(deployed.token, labelledTokenArtifact)
		expect(await requestCodes(desk.wallet, token, address)).toEqual([])

		// The validity nullifier binds the key's hash and E.x, so a wrong one reads a nullifier nobody pushed.
		for (const [key, ephX] of [
			[code.key + 1n, code.ephX],
			[code.key, code.ephX + 1n],
		]) {
			const wrong = payer.token.methods.pay_request(code.commitment, key, ephX, 30n)
			await expect(wrong.simulate({ from: payer.from } as never)).rejects.toThrow(/reading an unknown nullifier/)
		}

		const paid = await payRequest(payer, base.node, code, 30n)
		expect(paid.receipt.executionResult).toBe(TxExecutionResult.SUCCESS)
		// No expiry of its own: the opening carries the offset of a payment, which sets none either.
		const offset = (p: typeof opened.proven) => p.expirationTimestamp - p.anchorTimestamp
		expect(offset(opened.proven)).toBe(offset(paid.proven))
		const payBlock = Number(paid.receipt.blockNumber)
		// The payment proves the opening's validity nullifier as settled at its own anchor.
		expect(paid.proven.anchorBlock).toBeGreaterThanOrEqual(openBlock)
		expect(payBlock).toBeGreaterThan(paid.proven.anchorBlock)
		expect(await nullifiersOf(base.node, paid.receipt.txHash)).toEqual(
			expect.arrayContaining([await siloedRequestCompletion({ token, commitment: code.commitment }), ephemeral]),
		)
		const logged = (await paymentsOf(code.commitment)).map((p) => [
			p.payer.toString(),
			p.amount,
			p.ephX,
			p.intake.toString(),
			p.txHash.toString(),
			p.block,
		])
		expect(logged).toEqual([[payer.from.toString(), 30n, code.ephX, intake.toString(), paid.receipt.txHash.toString(), payBlock]])
		// The intake derives the note's label from the payment alone; the recipient's device holds the same.
		expect(await requestLabelOf(desk.wallet, token, address, code.ephX)).toBe(code.label)
		expect(await publicBalance(payer.token, payer.from)).toBe(20n)
		// The node's words for a second payment, which the page reads as paid only with this completion value.
		const completion = await siloedRequestCompletion({ token, commitment: code.commitment })
		await expect(
			payer.token.methods.pay_request(code.commitment, code.key, code.ephX, 1n).simulate({ from: payer.from } as never),
		).rejects.toThrow(`duplicate siloed nullifier 0x${completion.toString(16).padStart(64, "0")}`)

		paidNotes.push([code.label, 30n])
		expect(await recipient.wallet.getAddressBook()).toEqual([])
		expect(await recipientSees()).toEqual(paidNotes)
	})

	test("a payment over the payer's public balance reverts and leaves the request payable, and a retry lands", async () => {
		const { request: code } = await openRequest(recipient, base.node)
		const failed = await payRequest(rival, base.node, code, 21n)
		expect(failed.receipt.executionResult).toBe(TxExecutionResult.REVERTED)
		const completion = await siloedRequestCompletion({ token: deployed.token.address, commitment: code.commitment })
		expect(await nullifiersOf(base.node, failed.receipt.txHash)).not.toContain(completion)
		expect(await paymentsOf(code.commitment)).toEqual([])
		expect(await publicBalance(rival.token, rival.from)).toBe(20n)

		const retry = await payRequest(rival, base.node, code, 5n)
		expect(retry.receipt.executionResult).toBe(TxExecutionResult.SUCCESS)
		expect(await nullifiersOf(base.node, retry.receipt.txHash)).toContain(completion)
		expect((await paymentsOf(code.commitment)).map((p) => [p.txHash.toString(), p.amount])).toEqual([
			[retry.receipt.txHash.toString(), 5n],
		])
		expect(await publicBalance(rival.token, rival.from)).toBe(15n)
		paidNotes.push([code.label, 5n])
		expect(sorted(await recipientSees())).toEqual(sorted(paidNotes))
	})

	test("of two payments proved against one code before either lands, exactly one lands", async () => {
		const { request: code, receipt: opening } = await openRequest(recipient, base.node)
		const first = await prove(payer, payer.token.methods.pay_request(code.commitment, code.key, code.ephX, 7n))
		const second = await prove(rival, rival.token.methods.pay_request(code.commitment, code.key, code.ephX, 8n))
		for (const p of [first, second]) expect(p.anchorBlock).toBeGreaterThanOrEqual(Number(opening.blockNumber))
		const outcomes = await Promise.all(
			[first, second].map((p) =>
				land(base.node, p).then(
					(r) => r.executionResult as string,
					(e: Error) => `refused: ${e.message}`,
				),
			),
		)
		expect(
			outcomes.filter((o) => o === TxExecutionResult.SUCCESS),
			outcomes.join("; "),
		).toHaveLength(1)
		const winner = outcomes[0] === TxExecutionResult.SUCCESS ? { by: payer, amount: 7n } : { by: rival, amount: 8n }
		const payments = await paymentsOf(code.commitment)
		expect(payments.map((p) => [p.payer.toString(), p.amount])).toEqual([[winner.by.from.toString(), winner.amount]])
		expect(await publicBalance(payer.token, payer.from)).toBe(winner.by === payer ? 13n : 20n)
		expect(await publicBalance(rival.token, rival.from)).toBe(winner.by === rival ? 7n : 15n)
		paidNotes.push([code.label, winner.amount])
		expect(sorted(await recipientSees())).toEqual(sorted(paidNotes))
	})

	test("a payment proved before the intake pauses reverts in public when it lands after, and the code pays once the intake returns", async () => {
		const { request: code } = await openRequest(recipient, base.node)
		const before = await publicBalance(payer.token, payer.from)
		const proven = await prove(payer, payer.token.methods.pay_request(code.commitment, code.key, code.ephX, 3n))
		// The private step read the old intake at its anchor; only the public step sees the pause.
		await registry.setIntake(AztecAddress.ZERO)
		const late = await land(base.node, proven)
		await registry.setIntake(intake)
		expect(late.executionResult).toBe(TxExecutionResult.REVERTED)
		const completion = await siloedRequestCompletion({ token: deployed.token.address, commitment: code.commitment })
		expect(await nullifiersOf(base.node, late.txHash)).not.toContain(completion)
		expect(await paymentsOf(code.commitment)).toEqual([])
		expect(await publicBalance(payer.token, payer.from)).toBe(before)

		const retry = await payRequest(payer, base.node, code, 3n)
		expect(retry.receipt.executionResult).toBe(TxExecutionResult.SUCCESS)
		expect((await paymentsOf(code.commitment)).map((p) => p.txHash.toString())).toEqual([retry.receipt.txHash.toString()])
		paidNotes.push([code.label, 3n])
		expect(sorted(await recipientSees())).toEqual(sorted(paidNotes))
	})

	test("a fresh PXE holding only the recipient's keys finds every paid note's label and amount as a public note, and unshields one, admitted or not", async () => {
		const fresh = await connectPeer(nodeUrl)
		const { address } = await actorAccount(fresh.wallet, recipientSecret)
		expect(address.toString()).toBe(recipient.from.toString())
		const d = { wallet: fresh.wallet, from: address, fee: fresh.fee }
		const again = { ...d, ...(await attach(d, deployed)) }
		const found = await settled(
			() => publicNoteLabels(again.token, address),
			(v) => v.length === paidNotes.length,
			"the fresh PXE's request notes",
		)
		expect(sorted(found)).toEqual(sorted(paidNotes))

		expect(await labels(again.token, address)).toEqual([])

		const [label] = paidNotes[0] as [bigint, bigint]
		const admitted = tree([label], BIRTH_SIDE)
		await heartbeat(admitted.root)
		const send = () => seed(again.token.methods.transfer_private(payer.from, 12n, label, admitted.path(label, LIVE.root)))
		await expect(send().simulate({ from: address } as never)).rejects.toThrow(/Balance too low/)
		const before = await publicBalance(again.token, address)
		await again.token.methods.unshield_public_notes(12n, label).send(sendOpts(again) as never)
		await settled(
			() => publicBalance(again.token, address),
			(v) => v === before + 12n,
			"the recipient's public balance",
		)
		expect(await publicNoteValues(again.token, address, label)).toEqual([18n])
	})
})
