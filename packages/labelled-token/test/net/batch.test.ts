// The account entrypoint's call bound, which the web app's batched sends plan by: a sponsored
// transaction carries four label sends, and a first send to a recipient batches like any other.
import type { Contract } from "@aztec-labs/aztec.js/contracts"
import { BatchCall } from "@aztec-labs/aztec.js/contracts"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import { connectL2, connectPeer, createActor, freshActorSecret, type L2Base, settled } from "@pp/bridge-core/sandbox"
import { beforeAll, describe, expect, inject, test } from "vitest"
import { deployRegistry, tree } from "./registry"
import { attach, balance, type Deployed, type Device, deployStage, labels, sendOpts } from "./token"

const L = [0x3abe1n, 0x3abe2n, 0x3abe3n, 0x3abe4n, 0x3abe5n]
const POOL = tree(L)
const BIRTH = tree([0xb3abe1n])
const nodeUrl = inject("nodeUrl")

type Holder = Device & { stub: Contract; token: Contract }

let base: L2Base
let deployed: Deployed
let sender: Holder
let recipient: Holder

async function holder(peer: { wallet: Wallet; fee: Record<string, unknown> }): Promise<Holder> {
	const actor = await createActor(peer.wallet, base.node, peer.fee, freshActorSecret())
	const d = { wallet: peer.wallet, from: actor.address, fee: peer.fee }
	return { ...d, ...(await attach(d, deployed)) }
}

beforeAll(async () => {
	base = await connectL2(nodeUrl)
	const minter = { wallet: base.wallet, from: base.relayer, fee: base.fee }
	const registry = await deployRegistry(minter, base.node)
	deployed = await deployStage(minter, registry.address)
	sender = await holder(await connectPeer(nodeUrl))
	recipient = await holder(await connectPeer(nodeUrl))
	for (const l of L) await sender.stub.methods.mint(deployed.token.address, sender.from, 100n, l).send(sendOpts(sender) as never)
	await registry.post(POOL.root, BIRTH.root)
	await settled(
		() => balance(sender.token, sender.from),
		(v) => v === 500n,
		"the sender's 500",
	)
})

const transfers = (labels: bigint[], amount: bigint) =>
	labels.map((l) => sender.token.methods.transfer_private(recipient.from, amount, l, POOL.path(l, BIRTH.root)))

describe("batch: the entrypoint's bound", () => {
	test("four label sends to a new recipient land in one transaction, a fifth is refused, and the recipient reads that and the next send whole", async () => {
		// The SponsoredFPC's payment is the fifth call; the encoder refuses a sixth inside the wallet's send.
		await expect(new BatchCall(sender.wallet, transfers(L, 1n)).send(sendOpts(sender) as never)).rejects.toThrow(
			/Expected at most 5 function calls/,
		)
		await new BatchCall(sender.wallet, transfers(L.slice(0, 4), 10n)).send(sendOpts(sender) as never)
		// Sent at once, before anyone reads a balance: the first contact's handshake is the only one it can see.
		await new BatchCall(sender.wallet, transfers(L.slice(4), 10n)).send(sendOpts(sender) as never)
		await settled(
			() => balance(recipient.token, recipient.from),
			(v) => v === 50n,
			"the recipient's 50",
		)
		expect((await labels(recipient.token, recipient.from)).map(([l, v]) => [l, v]).sort((a, b) => Number(a[0] - b[0]))).toEqual(
			L.map((l) => [l, 10n]),
		)
		expect(await recipient.wallet.getAddressBook()).toEqual([])
		await settled(
			() => balance(sender.token, sender.from),
			(v) => v === 450n,
			"the sender's 450",
		)
	})
})
