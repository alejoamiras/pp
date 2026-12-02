// A spend's change goes back to its owner under an address-derived secret, with the tagging index
// the proving device assigns: spends proven from the same state must still all be found.
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { TxExecutionResult } from "@aztec-labs/aztec.js/tx"
import { actorAccount, connectL2, connectPeer, createActor, freshActorSecret, type L2Base, settled } from "@pp/bridge-core/sandbox"
import { beforeAll, describe, expect, inject, test } from "vitest"
import { land, prove } from "./internals"
import { deployRegistry, type Registry, tree } from "./registry"
import { attach, balance, type Deployed, type Device, deployStage, labels, sendOpts } from "./token"

const L1 = 0x1abe1n
const L2 = 0x2abe1n
const POOL = tree([L1, L2])
const BIRTH = tree([0xb1abe1n])
const nodeUrl = inject("nodeUrl")

let base: L2Base
let deployed: Deployed
let registry: Registry
let secret: `0x${string}`
let holder: Device & Awaited<ReturnType<typeof attach>>

beforeAll(async () => {
	base = await connectL2(nodeUrl)
	const minter = { wallet: base.wallet, from: base.relayer, fee: base.fee }
	registry = await deployRegistry(minter, base.node)
	deployed = await deployStage(minter, registry.address)
	const peer = await connectPeer(nodeUrl)
	secret = freshActorSecret()
	const actor = await createActor(peer.wallet, base.node, peer.fee, secret)
	const d = { wallet: peer.wallet, from: actor.address, fee: peer.fee }
	holder = { ...d, ...(await attach(d, deployed)) }
	const { stub } = await attach(minter, deployed)
	await stub.methods.mint(deployed.token.address, holder.from, 50n, L1).send(sendOpts(minter) as never)
	await stub.methods.mint(deployed.token.address, holder.from, 40n, L2).send(sendOpts(minter) as never)
	await settled(
		() => balance(holder.token, holder.from),
		(v) => v === 90n,
		"funded balance",
	)
})

const key = (xs: [bigint, bigint][]) =>
	xs
		.map(([l, a]) => `${l.toString(16)}:${a}`)
		.sort()
		.join(",")

const holds = (d: Device & { token: typeof holder.token }, want: [bigint, bigint][]) =>
	settled(
		async () => key(await labels(d.token, d.from)),
		(v) => v === key(want),
		`labels ${key(want)}`,
	)

describe("change", () => {
	test("two spends proven from the same state each return change that the owner's device and a keys-only restore find", async () => {
		await registry.post(POOL.root, BIRTH.root)
		const send = await prove(
			holder,
			holder.token.methods.transfer_private(await AztecAddress.random(), 20n, L1, POOL.path(L1, BIRTH.root)),
		)
		const exit = await prove(holder, holder.stub.methods.ragequit(deployed.token.address, 15n, L2))
		for (const proven of [send, exit]) expect((await land(base.node, proven)).executionResult).toBe(TxExecutionResult.SUCCESS)

		await holds(holder, [
			[L1, 30n],
			[L2, 25n],
		])

		const peer = await connectPeer(nodeUrl)
		const account = await actorAccount(peer.wallet, secret)
		const d = { wallet: peer.wallet, from: account.address, fee: peer.fee }
		const restored = { ...d, ...(await attach(d, deployed)) }
		await holds(restored, [
			[L1, 30n],
			[L2, 25n],
		])
		await restored.stub.methods.ragequit(deployed.token.address, 30n, L1).send(sendOpts(restored) as never)
		await restored.stub.methods.ragequit(deployed.token.address, 25n, L2).send(sendOpts(restored) as never)
		await settled(
			() => balance(restored.token, restored.from),
			(v) => v === 0n,
			"balance after leaving",
		)
	})
})
