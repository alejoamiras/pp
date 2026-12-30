/**
 * The two-label private exit and unshield on a local network, where TXE cannot reach: the exit pair's
 * one Outbox message for the sum, consumed from the real Outbox, with one record's expiry and no holder
 * in its public calls (P1); both pairs refused as setup-phase calls (P2); and each pair proven under one
 * record and reverted whole, both labels kept, once a post retires that root before inclusion (P3, P4).
 *
 * Both pairs share this file, and so one world on the suite's network: they need the same holder with
 * two claimed labels and the same registry posts, and this suite runs on every pull request, which the
 * token's own network suite does not. The cases share one chain and one holder, in order.
 */
import { getPublicEvents } from "@aztec-labs/aztec.js/events"
import type { FeePaymentMethod } from "@aztec-labs/aztec.js/fee"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { TxExecutionResult } from "@aztec-labs/aztec.js/tx"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { type AbiType, decodeFunctionSignature, EventSelector } from "@aztec-labs/stdlib/abi"
import { computeL2ToL1MessageHash } from "@aztec-labs/stdlib/hash"
import { aspLeaf, buildLeanImt, combinedPath, combineRoots, exitContentV1, POOL_SIDE } from "@pp/bridge-spec"
import type { Address } from "viem"
import { beforeAll, describe, expect, inject, it } from "vitest"
import { labelledTokenArtifact, tokenBridgeHubArtifact } from "../../../src/artifacts"
import { settled } from "../../../scripts/sandbox/context"
import { publicCallsOf, selectorOf } from "../public-calls"
import { land, type Proven, prove, runInSetup } from "../wallet-internals"
import {
	bootWorld,
	claim,
	consumeAsPortal,
	type Deposit,
	type Holder,
	labelBalance,
	newHolder,
	postRoots,
	proverOf,
	publicBalance,
	seeded,
	sendDeposit,
	untilConsumable,
	untilOutboxAccepts,
	type World,
} from "./hub-net"

const PAYEE = "0x000000000000000000000000000000000000bEEF" as Address
const HELD = 50n
const SPEND_WINDOW = 600n

const randomField = () => Fr.random().toBigInt()
const newDeposit = (amount: bigint): Deposit => ({
	amount,
	nullifier: randomField(),
	precommitment: randomField(),
	label: randomField(),
	claimSalt: randomField(),
})

/** One part of a pair call, as its ABI takes a `LabelPart`. */
function part(amount: bigint, label: bigint, path: ReturnType<typeof combinedPath>) {
	return { amount, label: new Fr(label), path: { index: path.index, depth: path.depth, siblings: [...path.siblings] } }
}

/** The transaction's one `PublicExitTicket`, emitted by the hub. */
async function exitTicketOf(world: World, proven: Proven) {
	const events = (tokenBridgeHubArtifact.outputs.structs.events ?? []) as (AbiType & { path: string; fields: never[] })[]
	const abiType = events.find((e) => e.path.endsWith("::PublicExitTicket"))
	if (!abiType) throw new Error("the hub artifact declares no PublicExitTicket")
	const metadata = {
		eventSelector: await EventSelector.fromSignature(decodeFunctionSignature("PublicExitTicket", abiType.fields)),
		abiType,
		fieldNames: (abiType.fields as { name: string }[]).map((f) => f.name),
	}
	const { events: found } = await getPublicEvents<Record<string, unknown>>(world.base.node, metadata, {
		contractAddress: world.hub,
		txHash: proven.tx.getTxHash() as never,
	})
	expect(found).toHaveLength(1)
	return found[0]?.event as Record<string, unknown>
}

/** A reverted pair landed only its setup phase: the protocol's nullifier, and no spend, change, message or log of ours. */
async function expectRevertedWhole(world: World, proven: Proven) {
	const effect = await world.base.node.getTxEffect(proven.tx.getTxHash())
	if (!effect) throw new Error("the node has no effect for the reverted pair")
	expect(effect.data.l2ToL1Msgs).toEqual([])
	expect(effect.data.noteHashes).toEqual([])
	expect(effect.data.privateLogs).toEqual([])
	expect(effect.data.nullifiers).toHaveLength(1)
	expect(effect.data.publicLogs.filter((l) => l.contractAddress.equals(world.hub) || l.contractAddress.equals(world.token))).toEqual([])
}

describe("the exit and unshield pairs on a local network", () => {
	let world: World
	let holder: Holder
	const [a, b] = [newDeposit(HELD), newDeposit(HELD)] as [Deposit, Deposit]
	const pool = buildLeanImt([aspLeaf(a.label), aspLeaf(b.label)])
	let birth = buildLeanImt([aspLeaf(randomField())]).root
	/** Each label's path to the registry root over `pool` and the current `birth`. */
	const pathOf = (i: 0 | 1) => combinedPath(pool.path(i), POOL_SIDE, birth)
	const exitPair = (amounts: [bigint, bigint]) =>
		seeded(
			holder.hub.methods.exit_private_pair(world.token, EthAddress.fromString(PAYEE), [
				part(amounts[0], a.label, pathOf(0)),
				part(amounts[1], b.label, pathOf(1)),
			]),
			world.token,
		)
	const unshieldPair = (amounts: [bigint, bigint]) =>
		seeded(
			holder.token.methods.unshield_pair([part(amounts[0], a.label, pathOf(0)), part(amounts[1], b.label, pathOf(1))]),
			world.token,
		)
	const balances = async () => [await labelBalance(holder, a.label), await labelBalance(holder, b.label)]

	beforeAll(async () => {
		world = await bootWorld(inject("hubNetwork"))
		holder = await newHolder(world)
		const sent = [await sendDeposit(world, holder.address, a), await sendDeposit(world, holder.address, b)]
		for (const { leaf } of sent) await untilConsumable(world, leaf)
		for (const [i, d] of [a, b].entries()) {
			await claim(holder, world, d, sent[i]?.index ?? -1n)
			await settled(
				() => labelBalance(holder, d.label),
				(v) => v === HELD,
				"a claimed label",
			)
		}
		await postRoots(world, { sequence: 1n, l1Block: 1n }, pool.root, birth)
	})

	it("P1: the exit pair sends one message for the sum, consumed from the real Outbox, under one record's expiry and with no holder in its public calls", async () => {
		const started = Date.now()
		const sum = 25n
		const proven = await prove(proverOf(holder), exitPair([15n, 10n]))
		expect(proven.expirationTimestamp).toBe(proven.anchorTimestamp + SPEND_WINDOW)

		const calls = publicCallsOf(proven.tx)
		expect(calls).toEqual([
			{
				to: world.token.toString(),
				from: world.token.toString(),
				calldata: [await selectorOf(labelledTokenArtifact, "finish_checked_burn"), combineRoots(pool.root, birth)],
			},
			{
				to: world.hub.toString(),
				from: world.hub.toString(),
				calldata: [await selectorOf(tokenBridgeHubArtifact, "_exit_ticket"), world.token.toBigInt(), BigInt(PAYEE), sum],
			},
		])
		const holderWord = holder.address.toBigInt()
		for (const c of calls) expect([BigInt(c.from), ...c.calldata]).not.toContain(holderWord)

		expect((await land(world.base.node, proven)).executionResult).toBe(TxExecutionResult.SUCCESS)
		expect(await settled(balances, ([x, y]) => x === HELD - 15n && y === HELD - 10n, "both labels after the exit")).toEqual([
			HELD - 15n,
			HELD - 10n,
		])
		const ticket = await exitTicketOf(world, proven)
		expect(String(ticket.token)).toBe(world.token.toString())
		expect(String(ticket.payee).toLowerCase()).toBe(PAYEE.toLowerCase())
		expect(BigInt(ticket.amount as bigint)).toBe(sum)

		const content = exitContentV1({ payee: PAYEE, amount: sum })
		const messageHash = computeL2ToL1MessageHash({
			l2Sender: world.hub,
			l1Recipient: EthAddress.fromString(world.portal.account.address),
			content: new Fr(content),
			rollupVersion: new Fr(world.rollupVersion),
			chainId: new Fr(world.l1ChainId),
		})
		const effect = await world.base.node.getTxEffect(proven.tx.getTxHash())
		if (!effect) throw new Error("the node has no effect for the exit pair")
		expect(effect.data.l2ToL1Msgs.map((m) => m.toString())).toEqual([messageHash.toString()])
		const acceptance = await untilOutboxAccepts(world, messageHash, proven.tx.getTxHash())
		expect((await consumeAsPortal(world, content, acceptance)).status).toBe("success")
		console.log(`P1: Outbox depth ${acceptance.depth}; exit pair to Outbox consume ${((Date.now() - started) / 1000).toFixed(1)} s`)
	})

	it('P2: each pair simulates in the app phase, and run ahead of the sponsor it fails with "setup phase"', async () => {
		const paid = holder.opts.fee as { paymentMethod: FeePaymentMethod }
		// Any call the app phase takes carries the setup phase's pair; this one reads a mapping.
		const app = holder.hub.methods.portal_for(world.token)
		for (const [name, pair] of [
			["the exit pair", exitPair([1n, 1n])],
			["the unshield pair", unshieldPair([1n, 1n])],
		] as const) {
			// The same call in the app phase simulates, so the phase is the only difference.
			await pair.simulate({ from: holder.address, fee: holder.opts.fee } as never)
			await expect(
				app.simulate({ from: holder.address, fee: { ...paid, paymentMethod: runInSetup(paid.paymentMethod, pair) } } as never),
				name,
			).rejects.toThrow(/setup phase/)
		}
	})

	it("P3: an exit pair proven under one record reverts whole once a post retires its root before inclusion, and both labels stay", async () => {
		const before = await balances()
		// The same roots again, seen at a later Ethereum block, give the anchor a known root time.
		await postRoots(world, { sequence: 2n, l1Block: 2n }, pool.root, birth)
		const proven = await prove(proverOf(holder), exitPair([5n, 5n]))
		// The node reports an assertion without its message: the same bytes passing before the post and
		// failing after it tie the revert to the retired root.
		expect((await world.base.node.simulatePublicCalls(proven.tx, false)).revertReason).toBeUndefined()
		birth = buildLeanImt([aspLeaf(randomField())]).root
		await postRoots(world, { sequence: 3n, l1Block: 3n }, pool.root, birth)
		expect((await world.base.node.simulatePublicCalls(proven.tx, false)).revertReason?.message).toMatch(/^Assertion failed/)
		expect((await land(world.base.node, proven)).executionResult).toBe(TxExecutionResult.REVERTED)
		await expectRevertedWhole(world, proven)
		expect(await balances()).toEqual(before)
	})

	it("P4: an unshield pair queues one public credit of the sum, and proven under one record it reverts whole once a post retires its root, both labels kept", async () => {
		const before = await balances()
		const proven = await prove(proverOf(holder), unshieldPair([4n, 3n]))
		// One credit of the sum: neither part is in a public call.
		expect(publicCallsOf(proven.tx)).toEqual([
			{
				to: world.token.toString(),
				from: world.token.toString(),
				calldata: [
					await selectorOf(labelledTokenArtifact, "finish_unshield"),
					holder.address.toBigInt(),
					7n,
					combineRoots(pool.root, birth),
				],
			},
		])
		expect((await world.base.node.simulatePublicCalls(proven.tx, false)).revertReason).toBeUndefined()
		await postRoots(world, { sequence: 4n, l1Block: 4n }, pool.root, buildLeanImt([aspLeaf(randomField())]).root)
		expect((await world.base.node.simulatePublicCalls(proven.tx, false)).revertReason?.message).toMatch(/^Assertion failed/)
		expect((await land(world.base.node, proven)).executionResult).toBe(TxExecutionResult.REVERTED)
		await expectRevertedWhole(world, proven)
		expect(await balances()).toEqual(before)
		expect(await publicBalance(holder)).toBe(0n)
	})
})
