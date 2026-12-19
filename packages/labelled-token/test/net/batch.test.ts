// The account entrypoint's call bound: a sponsored transaction carries four label sends, and a first send
// to a recipient batches like any other. Then `transfer_private_labels`, which the web app's sends use, at
// the nullifier limit: the heaviest shape the app's rule admits lands as an account's first transaction,
// and on a first contact the widest shape that fits lands and one label more is refused.
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import type { Contract, ContractFunctionInteraction } from "@aztec-labs/aztec.js/contracts"
import { BatchCall } from "@aztec-labs/aztec.js/contracts"
import { TxExecutionResult } from "@aztec-labs/aztec.js/tx"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import { actorAccount, connectL2, connectPeer, createActor, freshActorSecret, type L2Base, settled } from "@pp/bridge-core/sandbox"
import { beforeAll, describe, expect, inject, test } from "vitest"
import { land, proveFirst, type UndeployedAccount } from "./internals"
import { deployRegistry, type PathArg, type Registry, tree } from "./registry"
import { attach, balance, type Deployed, type Device, deployStage, labels, seeded, sendOpts } from "./token"

const L = [0x3abe1n, 0x3abe2n, 0x3abe3n, 0x3abe4n, 0x3abe5n]
// The rule's heaviest shape: 8 parts, 3 of 6 ten-unit notes and 5 of 5, each returning change.
const HEAVY = [0x3ac01n, 0x3ac02n, 0x3ac03n, 0x3ac04n, 0x3ac05n, 0x3ac06n, 0x3ac07n, 0x3ac08n]
const HEAVY_NOTES = [6, 6, 6, 5, 5, 5, 5, 5]
// Seven labels of 8 ten-unit notes: 6 of them, each returning change, are the most a first contact carries.
const WIDE = [0x3ad01n, 0x3ad02n, 0x3ad03n, 0x3ad04n, 0x3ad05n, 0x3ad06n, 0x3ad07n]
const POOL = tree([...L, ...HEAVY, ...WIDE])
const BIRTH = tree([0xb3abe1n])
const nodeUrl = inject("nodeUrl")

type Holder = Device & { stub: Contract; token: Contract }

let base: L2Base
let registry: Registry
let deployed: Deployed
let sender: Holder
let recipient: Holder

const withSeed = (call: ContractFunctionInteraction) => seeded(call, deployed.token.address)
/** `calls` for one transaction, its one output seed on the first. */
const oneSeed = (calls: ContractFunctionInteraction[]) => calls.map((c, i) => (i === 0 ? withSeed(c) : c))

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
	sender = await holder(await connectPeer(nodeUrl))
	recipient = await holder(await connectPeer(nodeUrl))
	for (const l of L)
		await withSeed(sender.stub.methods.mint(deployed.token.address, sender.from, 100n, l)).send(sendOpts(sender) as never)
	await registry.post(POOL.root, BIRTH.root)
	await settled(
		() => balance(sender.token, sender.from),
		(v) => v === 500n,
		"the sender's 500",
	)
})

const transfers = (labels: bigint[], amount: bigint) =>
	oneSeed(labels.map((l) => sender.token.methods.transfer_private(recipient.from, amount, l, POOL.path(l, BIRTH.root))))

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

/** An account registered in its own wallet and never deployed, holding nothing yet. */
async function undeployed(): Promise<Device & { account: UndeployedAccount; token: Contract }> {
	const peer = await connectPeer(nodeUrl)
	const { address, manager } = await actorAccount(peer.wallet, freshActorSecret())
	const d = { wallet: peer.wallet, from: address, fee: peer.fee }
	return { ...d, account: manager as unknown as UndeployedAccount, token: (await attach(d, deployed)).token }
}

/**
 * `counts[i]` ten-unit notes of `labels[i]` to `to`, which stays undeployed. The token delivers a mint only to the
 * account that proves it, so the sender mints each label's total to itself and then pays one note of each label
 * per transaction.
 */
async function seed(to: AztecAddress, labelList: bigint[], counts: number[]): Promise<void> {
	const totals = labelList.map((l, i): [bigint, bigint] => [l, 10n * BigInt(counts[i] ?? 0)])
	const minted = totals.reduce((sum, [, v]) => sum + v, 0n)
	const before = await balance(sender.token, sender.from)
	const mints = totals.map(([l, v]) => sender.stub.methods.mint(deployed.token.address, sender.from, v, l))
	for (let i = 0; i < mints.length; i += 4)
		await new BatchCall(sender.wallet, oneSeed(mints.slice(i, i + 4))).send(sendOpts(sender) as never)
	await settled(
		() => balance(sender.token, sender.from),
		(v) => v === before + minted,
		"the sender's seed",
	)
	await registry.post(POOL.root, BIRTH.root)
	for (let round = 0; round < Math.max(...counts); round++) {
		const parts = labelList.flatMap((l, i): [bigint, bigint][] => ((counts[i] ?? 0) > round ? [[l, 10n]] : []))
		await withSeed(sender.token.methods.transfer_private_labels(to, ...slots(parts))).send(sendOpts(sender) as never)
	}
	await settled(
		() => balance(sender.token, sender.from),
		(v) => v === before,
		"the sender's balance after seeding",
	)
}

const SLOTS = 8

/** `transfer_private_labels`'s arguments: slot `i` pays `parts[i]`, the rest are unused. */
function slots(parts: [bigint, bigint][]): [bigint[], bigint[], PathArg[]] {
	const unused = { ...POOL.path(L[0] as bigint, BIRTH.root), index: 0, depth: 0 }
	unused.siblings = unused.siblings.map(() => 0n)
	return [
		Array.from({ length: SLOTS }, (_, i) => parts[i]?.[1] ?? 0n),
		Array.from({ length: SLOTS }, (_, i) => parts[i]?.[0] ?? 0n),
		Array.from({ length: SLOTS }, (_, i) => (parts[i] ? POOL.path(parts[i][0], BIRTH.root) : unused)),
	]
}

describe("transfer_private_labels at the nullifier limit, as a first transaction", () => {
	let heavy: Awaited<ReturnType<typeof undeployed>>
	let wide: Awaited<ReturnType<typeof undeployed>>

	beforeAll(async () => {
		heavy = await undeployed()
		wide = await undeployed()
		await seed(heavy.from, HEAVY, HEAVY_NOTES)
		await seed(
			wide.from,
			WIDE,
			WIDE.map(() => 8),
		)
		await settled(
			() => balance(heavy.token, heavy.from),
			(v) => v === 430n,
			"the heavy sender's 430",
		)
		await settled(
			() => balance(wide.token, wide.from),
			(v) => v === 560n,
			"the wide sender's 560",
		)
	})

	// 1 + 2 (constructor) + 3 × 7 + 5 × 6 + 8 handshakes = 62 before the kernel squashes, the rule's ceiling;
	// change spends no nullifier.
	test("8 parts to a cold recipient land, and a fresh recipient device finds every note", async () => {
		const to = await undeployed()
		const parts = HEAVY.map((l, i): [bigint, bigint] => [l, (HEAVY_NOTES[i] ?? 0) === 6 ? 55n : 45n])
		const proven = await proveFirst(
			heavy,
			heavy.account,
			withSeed(heavy.token.methods.transfer_private_labels(to.from, ...slots(parts))),
		)
		expect((await land(base.node, proven)).executionResult).toBe(TxExecutionResult.SUCCESS)
		await settled(
			() => balance(to.token, to.from),
			(v) => v === 390n,
			"the recipient's 390",
		)
		expect((await labels(to.token, to.from)).sort((a, b) => Number(a[0] - b[0]))).toEqual(parts)
	})

	// 7 × 8: 1 + 2 + 7 × 9 + 7 = 73, refused; 6 × 8: 1 + 2 + 6 × 9 + 6 = 63, one past the app's rule, lands.
	test("7 x 8 on a first contact is refused; 6 x 8 lands", async () => {
		const to = await AztecAddress.random()
		const parts = (n: number) => WIDE.slice(0, n).map((l): [bigint, bigint] => [l, 75n])
		const labelsTo = (n: number) => withSeed(wide.token.methods.transfer_private_labels(to, ...slots(parts(n))))
		await expect(proveFirst(wide, wide.account, labelsTo(7))).rejects.toThrow(/Number of nullifiers exceeds the limit/)
		const proven = await proveFirst(wide, wide.account, labelsTo(6))
		expect((await land(base.node, proven)).executionResult).toBe(TxExecutionResult.SUCCESS)
		await settled(
			() => balance(wide.token, wide.from),
			(v) => v === 110n,
			"the wide sender's change and seventh label",
		)
	})
})
