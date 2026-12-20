// A (sender, recipient) pair's handshake is shared by every app and reused whatever its kind, and a
// restored device rediscovers only the announced, non-interactive ones.
import type { Contract, ContractFunctionInteraction } from "@aztec-labs/aztec.js/contracts"
import { actorAccount, connectL2, connectPeer, createActor, freshActorSecret, settled } from "@pp/bridge-core/sandbox"
import { beforeAll, describe, expect, inject, test } from "vitest"
import { handshakeResponder } from "./handshake"
import { importHandshake } from "./internals"
import { deployRegistry, type Registry, tree } from "./registry"
import { attach, balance, type Deployed, type Device, deployStage, seeded, sendOpts } from "./token"

const L = 0x1abe1n
const POOL = tree([L])
const BIRTH = tree([0xb4abe1n])
const nodeUrl = inject("nodeUrl")

let deployed: Deployed
let registry: Registry
let secret: `0x${string}`
let holder: Device
let mine: { stub: Contract; token: Contract }
const responder = handshakeResponder()
const seed = (call: ContractFunctionInteraction) => seeded(call, deployed.token.address)

beforeAll(async () => {
	const base = await connectL2(nodeUrl)
	const minter = { wallet: base.wallet, from: base.relayer, fee: base.fee }
	registry = await deployRegistry(minter, base.node)
	deployed = await deployStage(minter, registry.address)
	const peer = await connectPeer(nodeUrl, responder.hooks)
	secret = freshActorSecret()
	const actor = await createActor(peer.wallet, base.node, peer.fee, secret)
	const account = await actorAccount(peer.wallet, secret)
	responder.serve(account.secretKey, account.completeAddress)
	holder = { wallet: peer.wallet, from: actor.address, fee: peer.fee }
	mine = await attach(holder, deployed)
})

/** A device that holds only the account's keys and the contracts' public instances. */
async function restoredDevice(hooks?: Parameters<typeof connectPeer>[1]) {
	const peer = await connectPeer(nodeUrl, hooks)
	const account = await actorAccount(peer.wallet, secret)
	const device = { wallet: peer.wallet, from: account.address, fee: peer.fee }
	return { device, ...(await attach(device, deployed)) }
}

/** Polls long enough for a sync to have run, then requires the value never moved. */
async function stays<T>(read: () => Promise<T>, want: T, ms = 15_000): Promise<void> {
	const until = Date.now() + ms
	while (Date.now() < until) {
		expect(await read()).toEqual(want)
		await new Promise((r) => setTimeout(r, 1_000))
	}
}

describe("leaving from a restored device", () => {
	test("the embedded test wallet cannot open an interactive handshake", async () => {
		const plain = await restoredDevice()
		await expect(plain.stub.methods.probe_interactive_handshake().simulate({ from: plain.device.from } as never)).rejects.toThrow(
			/resolveCustomRequest/,
		)
	})

	test("a send to oneself reusing an interactive self-handshake is lost to a keys-only restore until its ephemeral key is imported", async () => {
		await mine.stub.methods.probe_interactive_handshake().send(sendOpts(holder) as never)
		// The wallet simulates before it proves and each run draws a fresh ephemeral key, so the
		// landed handshake is the last one signed.
		const signer = responder.signed.at(-1)
		if (!signer) throw new Error("no handshake was signed")
		// The mint reaches the holder under its own secret; the exact send to itself leaves no change, so its one
		// note goes out under the pair's interactive handshake.
		await seed(mine.stub.methods.mint(deployed.token.address, holder.from, 40n, L)).send(sendOpts(holder) as never)
		await registry.post(POOL.root, BIRTH.root)
		await settled(
			() => balance(mine.token, holder.from),
			(v) => v === 40n,
			"the minted balance",
		)
		await seed(mine.token.methods.transfer_private(holder.from, 40n, L, POOL.path(L, BIRTH.root))).send(sendOpts(holder) as never)

		const restored = await restoredDevice()
		await stays(() => balance(restored.token, restored.device.from), 0n)
		await expect(
			seed(restored.stub.methods.ragequit(deployed.token.address, 40n, L)).simulate({ from: restored.device.from } as never),
		).rejects.toThrow(/Balance too low/)

		await importHandshake(restored.device.wallet, restored.device.from, signer)
		await settled(
			() => balance(restored.token, restored.device.from),
			(v) => v === 40n,
			"balance after the import",
		)
		await seed(restored.stub.methods.ragequit(deployed.token.address, 40n, L)).send(sendOpts(restored.device) as never)
		await settled(
			() => balance(restored.token, restored.device.from),
			(v) => v === 0n,
			"balance after leaving",
		)
	})
})
