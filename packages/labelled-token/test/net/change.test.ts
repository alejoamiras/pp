// A spend's change goes back to its owner under an address-derived secret, with the tagging index the
// proving device assigns. Self-deliveries proven from the same state take the same index, so their
// transactions carry one tag in common; each must still be found. One proven after the other has landed
// takes the next.
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import type { ContractFunctionInteraction } from "@aztec-labs/aztec.js/contracts"
import { TxExecutionResult } from "@aztec-labs/aztec.js/tx"
import { actorAccount, connectL2, connectPeer, createActor, freshActorSecret, type L2Base, settled } from "@pp/bridge-core/sandbox"
import { beforeAll, describe, expect, inject, test } from "vitest"
import { land, type Proven, prove } from "./internals"
import { deployRegistry, type Registry, tree } from "./registry"
import { attach, balance, type Deployed, type Device, deployStage, labels, seeded, sendOpts } from "./token"

const L1 = 0x1abe1n
const L2 = 0x2abe1n
const POOL = tree([L1, L2])
const BIRTH = tree([0xb1abe1n])
const nodeUrl = inject("nodeUrl")

type Holder = Device & Awaited<ReturnType<typeof attach>>

let base: L2Base
let deployed: Deployed
let registry: Registry
let minter: Device

beforeAll(async () => {
	base = await connectL2(nodeUrl)
	minter = { wallet: base.wallet, from: base.relayer, fee: base.fee }
	registry = await deployRegistry(minter, base.node)
	deployed = await deployStage(minter, registry.address)
})

const seed = (call: ContractFunctionInteraction) => seeded(call, deployed.token.address)

/** A device holding the account `secret` derives, deploying the account first when asked. */
async function device(secret: `0x${string}`, deploy: boolean): Promise<Holder> {
	const peer = await connectPeer(nodeUrl)
	const from = deploy
		? (await createActor(peer.wallet, base.node, peer.fee, secret)).address
		: (await actorAccount(peer.wallet, secret)).address
	const d = { wallet: peer.wallet, from, fee: peer.fee }
	return { ...d, ...(await attach(d, deployed)) }
}

/** A new account on its own device, holding 50 of L1 and 40 of L2. */
async function funded(): Promise<{ secret: `0x${string}`; holder: Holder }> {
	const secret = freshActorSecret()
	const holder = await device(secret, true)
	await seed(holder.stub.methods.mint(deployed.token.address, holder.from, 50n, L1)).send(sendOpts(holder) as never)
	await seed(holder.stub.methods.mint(deployed.token.address, holder.from, 40n, L2)).send(sendOpts(holder) as never)
	await settled(
		() => balance(holder.token, holder.from),
		(v) => v === 90n,
		"funded balance",
	)
	return { secret, holder }
}

const send = async (h: Holder) => seed(h.token.methods.transfer_private(await AztecAddress.random(), 20n, L1, POOL.path(L1, BIRTH.root)))

const ragequit = (h: Holder, amount: bigint) => seed(h.stub.methods.ragequit(deployed.token.address, amount, L2))

/** The private-log tags two landed transactions have in common. */
async function sharedTags(a: Proven, b: Proven): Promise<string[]> {
	const tags = async (p: Proven) =>
		((await base.node.getTxEffect(p.tx.getTxHash()))?.data.privateLogs ?? []).map((l) => l.fields[0]?.toString())
	const [x, y] = [await tags(a), await tags(b)]
	return x.filter((t) => t !== undefined && y.includes(t)) as string[]
}

const key = (xs: [bigint, bigint][]) =>
	xs
		.map(([l, a]) => `${l.toString(16)}:${a}`)
		.sort()
		.join(",")

const holds = (d: Holder, want: [bigint, bigint][]) =>
	settled(
		async () => key(await labels(d.token, d.from)),
		(v) => v === key(want),
		`labels ${key(want)}`,
	)

describe("change", () => {
	test("two spends proven from the same state share a change tag, and the owner's device and a keys-only restore find both changes", async () => {
		const { secret, holder } = await funded()
		await registry.post(POOL.root, BIRTH.root)
		const paid = await prove(holder, await send(holder))
		const exit = await prove(holder, ragequit(holder, 15n))
		for (const proven of [paid, exit]) expect((await land(base.node, proven)).executionResult).toBe(TxExecutionResult.SUCCESS)
		expect(await sharedTags(paid, exit)).toHaveLength(1)

		await holds(holder, [
			[L1, 30n],
			[L2, 25n],
		])

		const restored = await device(secret, false)
		await holds(restored, [
			[L1, 30n],
			[L2, 25n],
		])
		await seed(restored.stub.methods.ragequit(deployed.token.address, 30n, L1)).send(sendOpts(restored) as never)
		await seed(restored.stub.methods.ragequit(deployed.token.address, 25n, L2)).send(sendOpts(restored) as never)
		await settled(
			() => balance(restored.token, restored.from),
			(v) => v === 0n,
			"balance after leaving",
		)
	})

	test("two devices holding the account's keys spend at once and share a change tag, and each device and a keys-only restore find both changes", async () => {
		const { secret, holder } = await funded()
		const other = await device(secret, false)
		await settled(
			() => balance(other.token, other.from),
			(v) => v === 90n,
			"the second device's balance",
		)
		await registry.post(POOL.root, BIRTH.root)
		const paid = await prove(holder, await send(holder))
		const exit = await prove(other, ragequit(other, 15n))
		for (const proven of [paid, exit]) expect((await land(base.node, proven)).executionResult).toBe(TxExecutionResult.SUCCESS)
		expect(await sharedTags(paid, exit)).toHaveLength(1)

		const want: [bigint, bigint][] = [
			[L1, 30n],
			[L2, 25n],
		]
		for (const d of [holder, other, await device(secret, false)]) await holds(d, want)
	})

	test("a spend proven after the previous one landed carries a change tag of its own", async () => {
		const { holder } = await funded()
		await registry.post(POOL.root, BIRTH.root)
		const paid = await prove(holder, await send(holder))
		expect((await land(base.node, paid)).executionResult).toBe(TxExecutionResult.SUCCESS)
		const exit = await prove(holder, ragequit(holder, 15n))
		expect((await land(base.node, exit)).executionResult).toBe(TxExecutionResult.SUCCESS)
		expect(await sharedTags(paid, exit)).toEqual([])
		await holds(holder, [
			[L1, 30n],
			[L2, 25n],
		])
	})

	test("a request opening and a spend proven from the same state share a tag", async () => {
		const { holder } = await funded()
		const opened = await prove(holder, holder.token.methods.open_request())
		const exit = await prove(holder, ragequit(holder, 15n))
		for (const proven of [opened, exit]) expect((await land(base.node, proven)).executionResult).toBe(TxExecutionResult.SUCCESS)
		expect(await sharedTags(opened, exit)).toHaveLength(1)
		await holds(holder, [
			[L1, 50n],
			[L2, 25n],
		])
	})
})
