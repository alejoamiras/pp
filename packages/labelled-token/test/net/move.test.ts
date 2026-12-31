// Checked spends between devices, and anchor-time checks against inclusion-time state: TXE proves
// and includes at one block, so only a live network can move the registry between the two.
import type { Contract, ContractFunctionInteraction } from "@aztec-labs/aztec.js/contracts"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import { TxExecutionResult } from "@aztec-labs/aztec.js/tx"
import { createAztecNodeDebugClient } from "@aztec-labs/stdlib/interfaces/client"
import { connectL2, connectPeer, createActor, freshActorSecret, type L2Base, settled } from "@pp/bridge-core/sandbox"
import { combineRoots } from "@pp/bridge-spec"
import { beforeAll, describe, expect, inject, test } from "vitest"
import { land, prove } from "./internals"
import { deployRegistry, type Registry, type Tree, tree } from "./registry"
import { attach, balance, type Deployed, type Device, deployStage, labels, seeded, sendOpts, values } from "./token"

const L = 0x1abe1n
const SPEND_WINDOW = 600n
const LIVE = tree([L, 0x2abe1n])
const REVOKED = tree([0x2abe1n])
const BIRTH = tree([0xb1abe1n])
const BIRTH_NEXT = tree([0xb2abe1n])
// Each a superset of the one before: posts that only add.
const BIRTH_MORE = tree([0xb1abe1n, 0xb2abe1n])
const BIRTH_MOST = tree([0xb1abe1n, 0xb2abe1n, 0xb3abe1n])
const nodeUrl = inject("nodeUrl")

type Holder = Device & { stub: Contract; token: Contract }

let base: L2Base
let deployed: Deployed
let registry: Registry
let alice: Holder
let bob: Holder
let racer: Holder
let fresh: Holder

async function holder(peer: { wallet: Wallet; fee: Record<string, unknown> }): Promise<Holder> {
	const actor = await createActor(peer.wallet, base.node, peer.fee, freshActorSecret())
	const d = { wallet: peer.wallet, from: actor.address, fee: peer.fee }
	return { ...d, ...(await attach(d, deployed)) }
}

beforeAll(async () => {
	base = await connectL2(nodeUrl)
	const minter = { wallet: base.wallet, from: base.relayer, fee: base.fee }
	registry = await deployRegistry(minter, base.node)
	deployed = await deployStage(minter, registry.address)
	const one = await connectPeer(nodeUrl)
	alice = await holder(one)
	racer = await holder(one)
	fresh = await holder(one)
	bob = await holder(await connectPeer(nodeUrl))
})

const heartbeat = () => registry.post(LIVE.root, BIRTH.root)
const settledBalance = (h: Holder, want: bigint) =>
	settled(
		() => balance(h.token, h.from),
		(v) => v === want,
		`balance ${want}`,
	)
const seed = (call: ContractFunctionInteraction) => seeded(call, deployed.token.address)
const mint = (h: Holder, amount: bigint) => seed(h.stub.methods.mint(deployed.token.address, h.from, amount, L)).send(sendOpts(h) as never)
const transfer = (h: Holder, to: Holder, amount: bigint, pool: Tree = LIVE) =>
	seed(h.token.methods.transfer_private(to.from, amount, L, pool.path(L, BIRTH.root)))
/** The stub's screened exit burn, as the hub's private exit makes it: its public step re-checks the anchored root. */
const exit = (h: Holder, amount: bigint, birth: Tree = BIRTH) =>
	seed(h.stub.methods.exit_checked(deployed.token.address, amount, L, LIVE.path(L, birth.root)))
const ragequit = (h: Holder, amount: bigint) => seed(h.stub.methods.ragequit(deployed.token.address, amount, L))

describe("move: discovery", () => {
	test("Bob finds (L, pool, 20) with no registered sender, Alice keeps (L, pool, 30), and Bob re-spends L", async () => {
		await mint(alice, 50n)
		await settledBalance(alice, 50n)
		await heartbeat()
		await transfer(alice, bob, 20n).send(sendOpts(alice) as never)
		expect(await bob.wallet.getAddressBook()).toEqual([])
		await settledBalance(bob, 20n)
		expect(await labels(bob.token, bob.from)).toEqual([[L, 20n]])
		await settledBalance(alice, 30n)
		expect(await labels(alice.token, alice.from)).toEqual([[L, 30n]])

		await heartbeat()
		await transfer(bob, alice, 8n).send(sendOpts(bob) as never)
		await settledBalance(bob, 12n)
		await settledBalance(alice, 38n)
	})
})

describe("move: anchor vs inclusion", () => {
	test("a transfer proven before a revoking post lands: its check read the record at its anchor", async () => {
		await heartbeat()
		const proven = await prove(alice, transfer(alice, bob, 10n))
		expect(proven.expirationTimestamp).toBe(proven.anchorTimestamp + SPEND_WINDOW)
		await registry.post(REVOKED.root, BIRTH.root)
		expect((await land(base.node, proven)).executionResult).toBe(TxExecutionResult.SUCCESS)
		await settledBalance(bob, 22n)
		await expect(transfer(alice, bob, 1n).simulate({ from: alice.from } as never)).rejects.toThrow(/NotMember/)
	})

	test("a checked exit reverts once a post retires its root, though only birth_root changed; its notes stay spendable, and a transfer proven before the revert is final lands", async () => {
		await mint(racer, 40n)
		await mint(racer, 20n)
		await settledBalance(racer, 60n)
		await heartbeat()
		const proven = await prove(racer, exit(racer, 15n))
		const calls = proven.tx.getPublicCallRequestsWithCalldata().filter((c) => c.request.contractAddress.equals(deployed.token.address))
		// `finish_checked_burn(anchored_root)` after the selector: the anchored record's one root, not its time or
		// either subtree.
		expect(calls.map((c) => c.calldata.slice(1).map((f) => f.toBigInt()))).toEqual([[combineRoots(LIVE.root, BIRTH.root)]])
		// The node reports an assertion without its message: the same bytes passing before the post
		// and failing after it tie the revert to the new birth root.
		expect((await base.node.simulatePublicCalls(proven.tx, false)).revertReason).toBeUndefined()
		await registry.post(LIVE.root, BIRTH_NEXT.root)
		expect((await base.node.simulatePublicCalls(proven.tx, false)).revertReason?.message).toMatch(/^Assertion failed/)
		const receipt = await land(base.node, proven)
		expect(receipt.executionResult).toBe(TxExecutionResult.REVERTED)
		const reverted = Number(receipt.blockNumber)
		expect(await values(racer.token, racer.from, L)).toEqual([40n, 20n])

		// A transfer proven right after the revert lands before a later block makes that revert final, which is when
		// the wallet drops whatever it left behind. The label's leaf stays on the pool side, so a path under the
		// record that reverted the exit still checks.
		const bobBefore = await balance(bob.token, bob.from)
		const sent = await prove(racer, seed(racer.token.methods.transfer_private(bob.from, 5n, L, LIVE.path(L, BIRTH_NEXT.root))))
		expect(await base.node.getBlockNumber("finalized"), "transfer proven before its revert is final").toBeLessThan(reverted)
		expect((await land(base.node, sent)).executionResult).toBe(TxExecutionResult.SUCCESS)

		// Then two more spends that make change, each proven once the one before lands.
		for (const [name, call] of [
			["checked exit", exit(racer, 10n, BIRTH_NEXT)],
			["partial ragequit", ragequit(racer, 10n)],
		] as const) {
			expect((await land(base.node, await prove(racer, call))).executionResult, name).toBe(TxExecutionResult.SUCCESS)
		}
		await settledBalance(racer, 35n)
		await settledBalance(bob, bobBefore + 5n)
	})

	test("a checked exit lands after a re-post of the same roots, and after A→B→A", async () => {
		await mint(fresh, 30n)
		await settledBalance(fresh, 30n)
		await heartbeat()
		const held = await prove(fresh, exit(fresh, 10n))
		await heartbeat()
		expect((await land(base.node, held)).executionResult).toBe(TxExecutionResult.SUCCESS)
		await settledBalance(fresh, 20n)

		await heartbeat()
		const aba = await prove(fresh, exit(fresh, 5n))
		await registry.post(REVOKED.root, BIRTH.root)
		await heartbeat()
		expect((await land(base.node, aba)).executionResult).toBe(TxExecutionResult.SUCCESS)
		await settledBalance(fresh, 15n)
	})

	test("a checked exit lands across a post that only adds, and reverts once a second one retires its root", async () => {
		await mint(fresh, 9n)
		await settledBalance(fresh, 24n)
		await heartbeat()
		const kept = await prove(fresh, exit(fresh, 2n))
		await registry.post(LIVE.root, BIRTH_MORE.root, true)
		expect((await land(base.node, kept)).executionResult).toBe(TxExecutionResult.SUCCESS)
		await settledBalance(fresh, 22n)
		// Proven at an anchor whose record holds the first root only as its prior.
		const dropped = await prove(fresh, exit(fresh, 3n))
		await registry.post(LIVE.root, BIRTH_MOST.root, true)
		expect((await land(base.node, dropped)).executionResult).toBe(TxExecutionResult.REVERTED)
		await settledBalance(fresh, 22n)
	})
})

// Last: the warp cannot be undone, and an attached network's clock belongs to someone else.
describe("move: expiry", () => {
	test.skipIf(!inject("ownsNetwork"))("a proof held past anchor + 600 s is refused at submission", async () => {
		await heartbeat()
		const proven = await prove(fresh, transfer(fresh, bob, 1n))
		await createAztecNodeDebugClient(nodeUrl).warpL2TimeAtLeastTo(Number(proven.expirationTimestamp) + 1)
		const error = await base.node.sendTx(proven.tx).then(
			() => null,
			(e: Error) => e.message,
		)
		expect(error).toMatch(/Invalid expiration timestamp/)
	})
})
