/**
 * The hub on a local network: the registration a relayer sends and the depositor's claim (N1), the
 * register leaf refused a second time (N8), the ragequit and its message consumed from the real Outbox
 * (N2), each refusal reaching a wallet by name before anything is sent (N3), the same two for the
 * public exit after an unshield (N4, N5), the private exit's phase guard and its public currency
 * check (N7, N6), a transfer and a claim proven before a reverted private exit is final (N11), and
 * claims reaching their claimer: alone, two in one transaction, and found again from the keys alone (N9),
 * and beside a ragequit proven from the same state (N10). The cases share one chain and, up to N11, one
 * holder, in order.
 */
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { BatchCall } from "@aztec-labs/aztec.js/contracts"
import { getPublicEvents } from "@aztec-labs/aztec.js/events"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import type { FeePaymentMethod } from "@aztec-labs/aztec.js/fee"
import { TxExecutionResult } from "@aztec-labs/aztec.js/tx"
import { type AbiType, decodeFunctionSignature, encodeArguments, EventSelector, type FunctionAbi } from "@aztec-labs/stdlib/abi"
import { computeL2ToL1MessageHash } from "@aztec-labs/stdlib/hash"
import { aspLeaf, buildLeanImt, combinedPath, combineRoots, exitContentV1, POOL_SIDE, ragequitContentV1 } from "@pp/bridge-spec"
import type { Address } from "viem"
import { beforeAll, describe, expect, inject, it } from "vitest"
import { labelledTokenArtifact, tokenBridgeHubArtifact } from "../../../src/artifacts"
import { settled } from "../../../scripts/sandbox/context"
import { freshActorSecret } from "../../../scripts/sandbox/l2"
import {
	bootWorld,
	claim,
	claimCall,
	consumeAsPortal,
	type Deposit,
	exitPrivate,
	type Holder,
	hubMappings,
	labelBalance,
	newHolder,
	postRoots,
	proverOf,
	publicBalance,
	registerToken,
	seeded,
	sendDeposit,
	unshield,
	untilConsumable,
	untilOutboxAccepts,
	transferPrivate,
	type World,
} from "./hub-net"
import { publicCallsOf, selectorOf } from "../public-calls"
import { land, type Proven, prove, runInSetup } from "../wallet-internals"

const PAYEE = "0x000000000000000000000000000000000000bEEF" as Address
const BRIDGED = 100n
const EXITED = 40n
const UNSHIELDED = 25n
const EXITED_PUBLICLY = 10n
const EXITED_PRIVATELY = 15n
const SPEND_WINDOW = 600n

const randomField = () => Fr.random().toBigInt()
const newDeposit = (amount: bigint): Deposit => ({
	amount,
	nullifier: randomField(),
	precommitment: randomField(),
	label: randomField(),
	claimSalt: randomField(),
})

type TxHash = { toString(): string }

async function ticketMetadata(name: "RagequitTicket" | "PublicExitTicket") {
	const events = (tokenBridgeHubArtifact.outputs.structs.events ?? []) as (AbiType & { path: string; fields: never[] })[]
	const abiType = events.find((e) => e.path.endsWith(`::${name}`))
	if (!abiType) throw new Error(`the hub artifact declares no ${name}`)
	return {
		eventSelector: await EventSelector.fromSignature(decodeFunctionSignature(name, abiType.fields)),
		abiType,
		fieldNames: (abiType.fields as { name: string }[]).map((f) => f.name),
	}
}

/** The transaction's one public event of `name`, emitted by the hub. */
async function ticketOf(world: World, txHash: TxHash, name: "RagequitTicket" | "PublicExitTicket") {
	const { events } = await getPublicEvents<Record<string, unknown>>(world.base.node, await ticketMetadata(name), {
		contractAddress: world.hub,
		txHash: txHash as never,
	})
	expect(events).toHaveLength(1)
	return events[0]?.event as Record<string, unknown>
}

/**
 * The transaction's only L2→L1 message is the hub's `content` to the portal, and the portal's
 * stand-in consumes it from the real Outbox (the portal's own `settle*` is the Solidity suites').
 * Returns the Outbox depth at which it became provable.
 */
async function consumedFromOutbox(world: World, txHash: TxHash, content: bigint): Promise<number> {
	const messageHash = computeL2ToL1MessageHash({
		l2Sender: world.hub,
		l1Recipient: EthAddress.fromString(world.portal.account.address),
		content: new Fr(content),
		rollupVersion: new Fr(world.rollupVersion),
		chainId: new Fr(world.l1ChainId),
	})
	const effect = await world.base.node.getTxEffect(txHash as never)
	if (!effect) throw new Error("the node has no effect for the exit")
	expect(effect.data.l2ToL1Msgs.map((m) => m.toString())).toEqual([messageHash.toString()])
	const acceptance = await untilOutboxAccepts(world, messageHash, txHash)
	const receipt = await consumeAsPortal(world, content, acceptance)
	expect(receipt.status).toBe("success")
	return acceptance.depth
}

describe("the hub on a local network", () => {
	let world: World
	let holder: Holder
	let d: Deposit
	let roots: { pool: ReturnType<typeof buildLeanImt>; birth: bigint }
	/** The deposit's label path to the registry root over `roots`. */
	const labelPath = () => combinedPath(roots.pool.path(0), POOL_SIDE, roots.birth)

	beforeAll(async () => {
		world = await bootWorld(inject("hubNetwork"))
		holder = await newHolder(world)
		d = { amount: BRIDGED, nullifier: randomField(), precommitment: randomField(), label: randomField(), claimSalt: randomField() }
	})

	it("N1: register_token from a relayer publishes the derived token, and the depositor's claim reaches their own wallet", async () => {
		expect(await world.base.node.getContract(world.token)).toBeDefined()
		expect(holder.address.equals(world.base.relayer), "the registrant is not the depositor").toBe(false)
		const { leaf, index } = await sendDeposit(world, holder.address, d)
		const beats = await untilConsumable(world, leaf)
		console.log(`N1: the deposit became consumable after ${beats} beat(s)`)
		await claim(holder, world, d, index)
		expect(
			await settled(
				() => labelBalance(holder, d.label),
				(v) => v === BRIDGED,
				"the claimed label balance",
			),
		).toBe(BRIDGED)
	})

	it("N8: the consumed register leaf, sent again, fails at its consume and leaves both mappings", async () => {
		const before = await hubMappings(world, world.token)
		expect(before).toEqual({ token: world.token.toString(), portal: world.portal.account.address.toLowerCase() })
		await expect(registerToken(world, world.registerIndex)).rejects.toThrow(/No non-nullified L1 to L2 message found/)
		expect(await hubMappings(world, world.token)).toEqual(before)
	})

	it("N2: the ragequit burns exactly, sends the v1 content, publishes its ticket, and the portal consumes it from the real Outbox", async () => {
		const started = Date.now()
		const exit = seeded(holder.hub.methods.ragequit(world.token, EthAddress.fromString(PAYEE), EXITED, new Fr(d.label)), world.token)
		const sent = (await exit.send(holder.opts as never)) as unknown as { receipt: { txHash: TxHash } }
		const txHash = sent.receipt.txHash
		const left = BRIDGED - EXITED
		expect(
			await settled(
				() => labelBalance(holder, d.label),
				(v) => v === left,
				"the label balance after the ragequit",
			),
		).toBe(left)

		const effect = await world.base.node.getTxEffect(txHash as never)
		if (!effect) throw new Error("the node has no effect for the ragequit")
		const holderField = holder.address.toField().toString()
		for (const log of effect.data.publicLogs) expect(log.fields.map((f) => f.toString())).not.toContain(holderField)

		const ticket = await ticketOf(world, txHash, "RagequitTicket")
		expect(String(ticket.token)).toBe(world.token.toString())
		expect(String(ticket.payee).toLowerCase()).toBe(PAYEE.toLowerCase())
		expect(BigInt(ticket.amount as bigint)).toBe(EXITED)
		expect(BigInt(ticket.label as bigint)).toBe(d.label)

		const depth = await consumedFromOutbox(world, txHash, ragequitContentV1({ payee: PAYEE, amount: EXITED, label: d.label }))
		console.log(`N2: Outbox depth ${depth}; ragequit to Outbox consume ${((Date.now() - started) / 1000).toFixed(1)} s`)
	})

	it("N3: the wallet refuses each invalid ragequit by name before sending it, and the label's balance stays", async () => {
		const before = await labelBalance(holder, d.label)
		expect(before).toBeGreaterThan(0n)
		const wide = new Fr(2n ** 160n)
		const ragequitAbi = tokenBridgeHubArtifact.functions.find((f) => f.name === "ragequit") as unknown as FunctionAbi
		// aztec.js `EthAddress.fromField` truncates; a raw field reaches the circuit unchanged.
		expect(encodeArguments(ragequitAbi, [world.token, wide, 1n, new Fr(d.label)])[1]?.toBigInt()).toBe(2n ** 160n)
		const cases: [string, unknown, bigint, bigint, RegExp][] = [
			["amount 0", EthAddress.fromString(PAYEE), 0n, d.label, /AmountOutOfRange/],
			["payee 0", EthAddress.ZERO, 1n, d.label, /ZeroPayee/],
			["the portal", EthAddress.fromString(world.portal.account.address), 1n, d.label, /exit payee is the portal/],
			["a payee word of 2^160", wide, 1n, d.label, /PayeeOutOfRange/],
			["label 0", EthAddress.fromString(PAYEE), 1n, 0n, /LabelOutOfRange/],
		]
		for (const [name, payee, amount, label, refusal] of cases) {
			const attempt = seeded(holder.hub.methods.ragequit(world.token, payee, amount, new Fr(label)), world.token).send(
				holder.opts as never,
			)
			await expect(attempt, name).rejects.toThrow(refusal)
			expect(await labelBalance(holder, d.label), name).toBe(before)
		}
	})

	// The token's burn log names the holder, so unlike N2 this case makes no privacy claim.
	it("N4: after an unshield, the public exit burns exactly, sends the v1 content, publishes its ticket, and the portal consumes it from the real Outbox", async () => {
		roots = { pool: buildLeanImt([aspLeaf(d.label)]), birth: buildLeanImt([aspLeaf(randomField())]).root }
		await postRoots(world, { sequence: 1n, l1Block: 1n }, roots.pool.root, roots.birth)
		await unshield(holder, UNSHIELDED, d.label, labelPath())
		expect(
			await settled(
				() => publicBalance(holder),
				(v) => v === UNSHIELDED,
				"the public balance after the unshield",
			),
		).toBe(UNSHIELDED)

		const started = Date.now()
		const sent = (await holder.hub.methods
			.exit_public(world.token, EthAddress.fromString(PAYEE), EXITED_PUBLICLY)
			.send(holder.opts as never)) as unknown as { receipt: { txHash: TxHash } }
		const txHash = sent.receipt.txHash
		const left = UNSHIELDED - EXITED_PUBLICLY
		expect(
			await settled(
				() => publicBalance(holder),
				(v) => v === left,
				"the public balance after the exit",
			),
		).toBe(left)

		const ticket = await ticketOf(world, txHash, "PublicExitTicket")
		expect(String(ticket.token)).toBe(world.token.toString())
		expect(String(ticket.payee).toLowerCase()).toBe(PAYEE.toLowerCase())
		expect(BigInt(ticket.amount as bigint)).toBe(EXITED_PUBLICLY)

		const depth = await consumedFromOutbox(world, txHash, exitContentV1({ payee: PAYEE, amount: EXITED_PUBLICLY }))
		console.log(`N4: Outbox depth ${depth}; public exit to Outbox consume ${((Date.now() - started) / 1000).toFixed(1)} s`)
	})

	it("N5: the wallet refuses each invalid public exit by name before sending it, and the public balance stays", async () => {
		const before = await publicBalance(holder)
		expect(before).toBeGreaterThan(0n)
		const payee = EthAddress.fromString(PAYEE)
		const cases: [string, AztecAddress, unknown, bigint, RegExp][] = [
			["amount 0", world.token, payee, 0n, /AmountOutOfRange/],
			["payee 0", world.token, EthAddress.ZERO, 1n, /ZeroPayee/],
			["the portal", world.token, EthAddress.fromString(world.portal.account.address), 1n, /exit payee is the portal/],
			["a payee word of 2^160", world.token, new Fr(2n ** 160n), 1n, /PayeeOutOfRange/],
			["an unregistered token", AztecAddress.fromBigIntUnsafe(0xdeadn), payee, 1n, /uninitialized PublicImmutable/],
		]
		for (const [name, token, to, amount, refusal] of cases) {
			const attempt = holder.hub.methods.exit_public(token, to, amount).send(holder.opts as never)
			await expect(attempt, name).rejects.toThrow(refusal)
			expect(await publicBalance(holder), name).toBe(before)
		}
	})

	it('N7: the private exit simulates in the app phase, and run ahead of the sponsor it fails with "setup phase"', async () => {
		const exit = exitPrivate(holder, world, EthAddress.fromString(PAYEE), 1n, d.label, labelPath())
		// The same call in the app phase simulates, so the phase is the only difference.
		await exit.simulate({ from: holder.address, fee: holder.opts.fee } as never)
		const paid = holder.opts.fee as { paymentMethod: FeePaymentMethod }
		const app = holder.hub.methods.exit_public(world.token, EthAddress.fromString(PAYEE), 1n)
		await expect(
			app.simulate({ from: holder.address, fee: { ...paid, paymentMethod: runInSetup(paid.paymentMethod, exit) } } as never),
		).rejects.toThrow(/setup phase/)
	})

	it("N6: a private exit proven under one record carries no holder in its public calls, and reverts whole once a post retires its root before inclusion", async () => {
		const before = await labelBalance(holder, d.label)
		expect(before).toBeGreaterThan(EXITED_PRIVATELY)
		// N4 left sequence 1. The same roots again, seen at a later L1 block, give the anchor a known root time.
		const t = await postRoots(world, { sequence: 2n, l1Block: 2n }, roots.pool.root, roots.birth)
		const started = Date.now()
		const proven = await prove(
			proverOf(holder),
			exitPrivate(holder, world, EthAddress.fromString(PAYEE), EXITED_PRIVATELY, d.label, labelPath()),
		)
		expect(proven.anchorTimestamp).toBeGreaterThanOrEqual(t)
		expect(proven.expirationTimestamp).toBe(proven.anchorTimestamp + SPEND_WINDOW)

		const calls = publicCallsOf(proven.tx)
		expect(calls).toEqual([
			{
				to: world.token.toString(),
				from: world.token.toString(),
				calldata: [await selectorOf(labelledTokenArtifact, "finish_checked_burn"), combineRoots(roots.pool.root, roots.birth)],
			},
			{
				to: world.hub.toString(),
				from: world.hub.toString(),
				calldata: [
					await selectorOf(tokenBridgeHubArtifact, "_exit_ticket"),
					world.token.toBigInt(),
					BigInt(PAYEE),
					EXITED_PRIVATELY,
				],
			},
		])
		const holderWord = holder.address.toBigInt()
		for (const c of calls) expect([BigInt(c.from), ...c.calldata]).not.toContain(holderWord)

		// The node reports an assertion without its message: the same bytes passing before the post and
		// failing after it tie the revert to the retired root.
		expect((await world.base.node.simulatePublicCalls(proven.tx, false)).revertReason).toBeUndefined()
		await postRoots(world, { sequence: 3n, l1Block: 3n }, roots.pool.root, buildLeanImt([aspLeaf(randomField())]).root)
		expect((await world.base.node.simulatePublicCalls(proven.tx, false)).revertReason?.message).toMatch(/^Assertion failed/)
		const receipt = await land(world.base.node, proven)
		expect(receipt.executionResult).toBe(TxExecutionResult.REVERTED)

		const effect = await world.base.node.getTxEffect(proven.tx.getTxHash())
		if (!effect) throw new Error("the node has no effect for the reverted exit")
		// Only the setup phase lands: the protocol's own nullifier, and no burn, change note or its log.
		expect(effect.data.l2ToL1Msgs).toEqual([])
		expect(effect.data.noteHashes).toEqual([])
		expect(effect.data.privateLogs).toEqual([])
		expect(effect.data.nullifiers).toHaveLength(1)
		expect(effect.data.publicLogs.filter((l) => l.contractAddress.equals(world.hub) || l.contractAddress.equals(world.token))).toEqual(
			[],
		)
		expect(await labelBalance(holder, d.label)).toBe(before)
		console.log(`N6: prove to reverted landing ${((Date.now() - started) / 1000).toFixed(1)} s`)
	})

	it("N11: a transfer that makes change and a claim, proven before a reverted private exit's block is final, land, and the exit lands after them", async () => {
		const extra = newDeposit(30n)
		const { leaf, index } = await sendDeposit(world, holder.address, extra)
		await untilConsumable(world, leaf)
		const before = await labelBalance(holder, d.label)
		const birthSide = () => buildLeanImt([aspLeaf(randomField())]).root
		const under = (birth: bigint) => combinedPath(roots.pool.path(0), POOL_SIDE, birth)
		const payee = EthAddress.fromString(PAYEE)
		// An exit proven under one record, then a post that retires its root, changing only the birth side: it reverts.
		const was = birthSide()
		await postRoots(world, { sequence: 4n, l1Block: 4n }, roots.pool.root, was)
		const exit = await prove(proverOf(holder), exitPrivate(holder, world, payee, EXITED_PRIVATELY, d.label, under(was)))
		const now = birthSide()
		await postRoots(world, { sequence: 5n, l1Block: 5n }, roots.pool.root, now)
		const receipt = await land(world.base.node, exit)
		expect(receipt.executionResult).toBe(TxExecutionResult.REVERTED)
		const reverted = Number(receipt.blockNumber)

		// Each proven from the state the revert left, before a later block makes it final: once final, the
		// wallet would have dropped whatever the revert left behind.
		const finalized = async (name: string) => {
			const at = await world.base.node.getBlockNumber("finalized")
			console.log(`N11: ${name} proven at finalized ${at}, revert in ${reverted}`)
			return at
		}
		const early = [
			["transfer", transferPrivate(holder, holder.address, 10n, d.label, under(now))],
			["claim", seeded(claimCall(holder, world, extra, index), world.token)],
		] as const
		const proofs = []
		for (const [name, call] of early) {
			proofs.push({ name, proven: await prove(proverOf(holder), call) })
			expect(await finalized(name), `${name} proven before the revert is final`).toBeLessThan(reverted)
		}
		for (const { name, proven } of proofs)
			expect((await land(world.base.node, proven)).executionResult, name).toBe(TxExecutionResult.SUCCESS)

		const again = await prove(proverOf(holder), exitPrivate(holder, world, payee, EXITED_PRIVATELY, d.label, under(now)))
		await finalized("exit")
		expect((await land(world.base.node, again)).executionResult).toBe(TxExecutionResult.SUCCESS)
		await settled(
			() => Promise.all([labelBalance(holder, d.label), labelBalance(holder, extra.label)]),
			([label, claimed]) => label === before - EXITED_PRIVATELY && claimed === extra.amount,
			"the exited label and the claimed one",
		)
	})

	describe("claims", () => {
		const secret = freshActorSecret()
		const ds = [newDeposit(100n), newDeposit(30n), newDeposit(20n)]
		let claimer: Holder

		it("N9: one claim, then two in one transaction, reach the claimer's wallet and a device restored from its keys alone", async () => {
			const started = Date.now()
			claimer = await newHolder(world, secret)
			const sent: Awaited<ReturnType<typeof sendDeposit>>[] = []
			for (const x of ds) sent.push(await sendDeposit(world, claimer.address, x))
			for (const { leaf } of sent) await untilConsumable(world, leaf)
			// `a` alone, then `b` and `c` in one transaction, which carries one output seed, on `b`.
			const [a, b, c] = ds.map((x, i) => {
				const call = claimCall(claimer, world, x, sent[i]?.index ?? -1n)
				return i === 2 ? call : seeded(call, world.token)
			})
			await a?.send(claimer.opts as never)
			await new BatchCall(claimer.wallet, [b, c] as never).send(claimer.opts as never)
			const restored = await newHolder(world, secret, false)
			expect(restored.address.equals(claimer.address)).toBe(true)
			for (const h of [claimer, restored])
				for (const x of ds)
					await settled(
						() => labelBalance(h, x.label),
						(v) => v === x.amount,
						"a claimed label",
					)
			console.log(`N9: ${((Date.now() - started) / 1000).toFixed(1)} s`)
		})

		it("N10: a claim and a ragequit proven from one state, before either is sent, carry one tag in common and both reach the claimer", async () => {
			const started = Date.now()
			const [first] = ds as [Deposit]
			const x = newDeposit(25n)
			const { leaf, index } = await sendDeposit(world, claimer.address, x)
			await untilConsumable(world, leaf)
			const claimed = await prove(proverOf(claimer), seeded(claimCall(claimer, world, x, index), world.token))
			const exited = await prove(
				proverOf(claimer),
				seeded(claimer.hub.methods.ragequit(world.token, EthAddress.fromString(PAYEE), 10n, new Fr(first.label)), world.token),
			)
			for (const p of [claimed, exited]) expect((await land(world.base.node, p)).executionResult).toBe(TxExecutionResult.SUCCESS)
			const tags = async (p: Proven) =>
				((await world.base.node.getTxEffect(p.tx.getTxHash()))?.data.privateLogs ?? []).map((l) => l.fields[0]?.toString())
			// Each transaction's one private log is its note's: the claim's mint and the ragequit's change.
			const [ofClaim, ofExit] = [await tags(claimed), await tags(exited)]
			expect(ofClaim).toHaveLength(1)
			expect(ofExit).toHaveLength(1)
			expect(ofClaim[0]).toBeDefined()
			expect(ofClaim[0]).toBe(ofExit[0])
			await settled(
				() => labelBalance(claimer, x.label),
				(v) => v === x.amount,
				"the claim",
			)
			await settled(
				() => labelBalance(claimer, first.label),
				(v) => v === first.amount - 10n,
				"the ragequit's change",
			)
			console.log(`N10: ${((Date.now() - started) / 1000).toFixed(1)} s`)
		})
	})
})
