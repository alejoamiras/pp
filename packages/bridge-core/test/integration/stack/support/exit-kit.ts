import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { ExecutionPayload, mergeExecutionPayloads } from "@aztec-labs/stdlib/tx"
import { type Address, erc20Abi, type Hash } from "viem"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { afterAll, beforeAll, expect } from "vitest"
import { labelledTokenArtifact, tokenBridgeHubArtifact } from "../../../../src/artifacts"
import { localCosigner } from "../../../../scripts/local-cosigner"
import { effectAnchorer } from "../../../../src/chain/tx-effect"
import { type BridgeClient, clientIo, createBridgeClient } from "../../../../src/client/bridge-client"
import { cosignFor, type ExitContext, type ExitCosigner, type PolicyExitCosigner, settleData } from "../../../../src/client/exits-chain"
import { namedDeployment, verifyDeployment } from "../../../../src/client/deployment"
import { bridgeNode } from "../../../../src/client/node-transport"
import { exitReads } from "../../../../src/client/exits-chain"
import { callPayload, sponsored } from "../../../../src/client/payload"
import { prepareBridgeSpend } from "../../../../src/client/prepare"
import type { SettleRequestContext } from "../../../../src/client/settle-request"
import type { BridgeSession } from "../../../../src/client/session"
import { LOCAL_TIMING } from "../../../../src/client/timing"
import type { BridgeReceipt, ExitStatus, ExitTicket } from "../../../../src/client/types"
import { outputSeedCapsule, withOneOutputSeed } from "../../../../src/output-seed"
import { memoryStore } from "../../../../src/test/client-fakes"
import {
	type Account,
	account,
	type Device,
	device,
	type Holder,
	type Owner,
	oweBeats,
	owner,
	seedOf,
	send,
	sender,
	sessionOf,
} from "./actors"
import { poolPath } from "./pool-path"
import { attached, l1Client } from "./stack"

/** Each status poll waits this long; the heartbeat ticks every 2 s. */
const POLL_MS = 1_000
const STATUS_TIMEOUT_MS = 180_000
/** A bridge's message is claimable a few checkpoints after its L1 block; waiting this long means the stack stopped. */
const CLAIMABLE_TIMEOUT_MS = 120_000

/** `c.waitClaimable(r)`, failing with what it waited for once `CLAIMABLE_TIMEOUT_MS` passes. */
async function claimable(c: BridgeClient, r: BridgeReceipt): Promise<void> {
	const signal = AbortSignal.timeout(CLAIMABLE_TIMEOUT_MS)
	await c.waitClaimable(r, { signal }).catch((e: unknown) => {
		if (!signal.aborted) throw e
		throw new Error(`the bridge's L1→L2 message ${r.messageKey} was not claimable within ${CLAIMABLE_TIMEOUT_MS / 1000} s`)
	})
}

/** A fresh payee that holds nothing, so its balance is exactly what settles to it. */
export const freshPayee = (): Address => privateKeyToAccount(generatePrivateKey()).address

/**
 * One payload for several sponsored claims: the first keeps its payment and its output seed, the rest add their
 * claim calls only, so the account's entrypoint runs one fee call and stays within its five calls.
 */
export function oneTransaction(payloads: readonly ExecutionPayload[]): ExecutionPayload {
	const [first, ...rest] = payloads
	if (!first) throw new Error("no payload")
	const claims = rest.map(
		(p) =>
			new ExecutionPayload(
				p.calls.filter((c) => c.name === "claim_from_pool"),
				[],
				[],
				[],
			),
	)
	return mergeExecutionPayloads([first, ...claims])
}

type Stack = ReturnType<typeof attached>

/** The context the client's exit reads run in, co-signing with the local stack's dev key. */
async function exitContextOn(m: Stack): Promise<ExitContext> {
	const io = clientIo(m, memoryStore().store)
	const deployment = { ...(await verifyDeployment(io.reader, io.node, namedDeployment(m))), maxBatch: 1 }
	const effects = effectAnchorer(io.node)
	return { deployment, reader: io.reader, node: io.node, timing: LOCAL_TIMING, effects, cosigner: localCosigner(m) }
}

/** The settle request builder's context: the exit context's deployment and reader, over the whole node. */
const settleContextOn = async (m: Stack): Promise<SettleRequestContext> => ({ ...(await exitContextOn(m)), node: bridgeNode(m.aztecNode) })

/** The ticket's Outbox witness, read the way `exitStatus` reads it. */
async function witnessOn(m: Stack, t: ExitTicket) {
	const io = exitReads(await exitContextOn(m))
	return io.witness(t, await io.pin())
}

/** Settles `t`'s exit id at the Outbox leaf of `leafOf`, an identical exit, as any caller with `t`'s co-signature may. */
async function settleAtOn(m: Stack, t: ExitTicket, leafOf: ExitTicket): Promise<Hash> {
	const c = await exitContextOn(m)
	const io = exitReads(c)
	const w = await io.witness(leafOf, await io.pin())
	if (!w) throw new Error("no Outbox root covers the leaf's ticket yet")
	const cosign = await cosignFor(c, t, w)
	const l1 = await sender(m)
	const data = settleData(t, w, cosign!)
	const hash = await l1.sendTransaction({ account: l1.account!, chain: l1.chain, to: c.deployment.portal, data })
	expect((await l1Client(m).waitForTransactionReceipt({ hash })).status).toBe("success")
	return hash
}

/** A ragequit's one part: an amount under its label. */
export type RagequitPart = { label: bigint; amount: bigint }

/** One `ragequit` call per part, in order, each under its own label to `payee`, with one output seed and no fee payment. */
async function ragequitPartsOn(m: Stack, payee: Address, parts: readonly RagequitPart[]): Promise<ExecutionPayload> {
	const hub = AztecAddress.fromStringUnsafe(m.bridge.hub)
	const token = AztecAddress.fromStringUnsafe(m.bridge.token)
	const calls = await Promise.all(
		parts.map((p) =>
			callPayload(tokenBridgeHubArtifact, hub, "ragequit", [token, EthAddress.fromString(payee), p.amount, new Fr(p.label)]),
		),
	)
	return withOneOutputSeed(mergeExecutionPayloads(calls), token)
}

/** One `ragequit` call per amount, all under `label` to `payee`, with one output seed and no fee payment. */
const ragequitCallsOn = (m: Stack, payee: Address, label: bigint, amounts: readonly bigint[]): Promise<ExecutionPayload> =>
	ragequitPartsOn(
		m,
		payee,
		amounts.map((amount) => ({ label, amount })),
	)

/**
 * `holder`'s sponsored move of `amount` of its `label` notes to its public balance, from `d`, proven on the path of the
 * bot's latest post. A case file runs alone and every approval is an actor's own call, so no other label is approved
 * between that read and the unshield's inclusion.
 */
async function unshieldOn(m: Stack, d: Device, holder: Holder, label: bigint, amount: bigint) {
	const path = await poolPath(m, d, label)
	const arg = { index: path.index, depth: path.depth, siblings: [...path.siblings] }
	const call = await callPayload(labelledTokenArtifact, d.token, "unshield", [amount, new Fr(label), arg], [outputSeedCapsule(d.token)])
	return send(d, holder.address, await sponsored(call))
}

/** The kit's reads and sends that need only the stack. */
const reads = (m: Stack) => ({
	settleContext: () => settleContextOn(m),
	witness: (t: ExitTicket) => witnessOn(m, t),
	settleAt: (t: ExitTicket, leafOf: ExitTicket) => settleAtOn(m, t, leafOf),
	ragequitCalls: (payee: Address, label: bigint, amounts: readonly bigint[]) => ragequitCallsOn(m, payee, label, amounts),
	ragequitParts: (payee: Address, parts: readonly RagequitPart[]) => ragequitPartsOn(m, payee, parts),
})

/** One exit file's setup on the attached stack: a device its hooks start and stop, and the fixtures its cases share. */
export function exitKit(name: string) {
	const m = attached()
	const timings: Record<string, number> = {}
	let dev: Device

	beforeAll(async () => {
		dev = await device(m, name)
	})

	afterAll(async () => {
		await dev?.stop()
		console.log(`[${name}] timings ms: ${JSON.stringify(timings)}`)
	})

	return kitOn(m, () => dev, timings)
}

/**
 * The kit's fixtures on `m`, whichever generation its bridge block names, sent from the device `dev` returns, which must
 * know that generation's hub and token. `timed` records into `timings`.
 */
export function kitOn(m: Stack, dev: () => Device, timings: Record<string, number> = {}) {
	const seed = seedOf(m)
	const chain = l1Client(m)

	/** A client whose settles `cosigner` signs; with none, every settle it would send fails closed. */
	const clientWith = (cosigner?: ExitCosigner | PolicyExitCosigner): BridgeClient =>
		createBridgeClient({ manifest: m, journal: memoryStore().store, cosigner })
	const client = (): BridgeClient => clientWith(localCosigner(m))

	/**
	 * `o`'s first note, bridged as `values` to `to`, which must already be deployed, or else to one fresh account, each
	 * bridge spending the change of the one before, so every bridged note carries that note's label. Returns once every
	 * bridge is claimable and, for a fresh account, once it is deployed, sponsored.
	 */
	async function bridgedFrom<H extends Holder = Account>(o: Owner, values: readonly bigint[], to?: H) {
		const session: BridgeSession = await sessionOf(m, o)
		const c = client()
		const holder: H | Account = to ?? (await account(dev()))
		const receipts: BridgeReceipt[] = []
		let note = o.notes[0]!.commitment
		for (const amount of values) {
			await c.preflight({ recipient: holder.address, wallet: dev().wallet })
			const spend = await prepareBridgeSpend(session, { note, amount, portal: m.bridge.portal, recipient: holder.address })
			expect(spend.change.label).toBe(o.notes[0]!.label)
			// Logged, as submit re-proves a stale root without failing, and side-by-side bridges move one another's state root.
			const onReprove = (code: string) => console.log(`[reprove] bridge of ${amount} from ${o.address}: ${code}`)
			receipts.push(await c.submit(spend, await sender(m), session, { onReprove }))
			note = spend.change.commitment
		}
		for (const r of receipts) await claimable(c, r)
		if (!to) await holder.deploy()
		return { o, session, client: c, holder, receipts, label: o.notes[0]!.label }
	}

	/** One owner's deposit of `deposit`, bridged as `bridgedFrom` bridges it. */
	const bridged = async <H extends Holder = Account>(deposit: bigint, values: readonly bigint[], to?: H) =>
		bridgedFrom(await owner(m, seed, [deposit]), values, to)

	/** `bridged`'s notes, all claimed in one sponsored transaction. */
	async function claimed(deposit: bigint, values: readonly bigint[]) {
		const { receipts, ...rest } = await bridged(deposit, values)
		const claims = await Promise.all(receipts.map((r) => rest.client.claimPayload(rest.session, r)))
		await send(dev(), rest.holder.address, oneTransaction(claims))
		return rest
	}

	/** One sponsored transaction from `holder` holding one `ragequit` per amount, all under `label` to `payee`, and one seed. */
	async function ragequit(holder: Holder, payee: Address, label: bigint, amounts: readonly bigint[]) {
		return send(dev(), holder.address, await sponsored(await ragequitCallsOn(m, payee, label, amounts)))
	}

	/** Polls `t`'s status until it is `want`; returns every status read, in order, without repeats. */
	async function until(c: BridgeClient, t: ExitTicket, want: ExitStatus): Promise<ExitStatus[]> {
		const seen: ExitStatus[] = []
		for (const end = Date.now() + STATUS_TIMEOUT_MS; ; await new Promise((r) => setTimeout(r, POLL_MS))) {
			const s = await c.exitStatus(t)
			if (seen.at(-1) !== s) seen.push(s)
			if (s === want) return seen
			if (Date.now() > end) throw new Error(`the ticket read ${seen.join(" → ")}, never ${want}`)
		}
	}

	/**
	 * Drives blocks with Ethereum transfers, each owing the heartbeat two beats, until the Aztec tip
	 * sits in an epoch after `epoch`: the next transaction then lands in a later epoch.
	 */
	async function intoLaterEpoch(epoch: number): Promise<void> {
		const { node } = dev()
		const { epochDuration } = await node.getL1Constants()
		const tipEpoch = async () => {
			const tip = await node.getBlockData(await node.getBlockNumber())
			return Math.floor(Number(tip?.header.globalVariables.slotNumber) / Number(epochDuration))
		}
		for (let i = 0; i < 20; i++) {
			if ((await tipEpoch()) > epoch) return
			const before = await node.getBlockNumber()
			await oweBeats(m)
			for (let j = 0; (await node.getBlockNumber()) <= before; j++) {
				if (j === 60) throw new Error("no Aztec block followed an Ethereum transfer within 60 s")
				await new Promise((r) => setTimeout(r, POLL_MS))
			}
		}
		throw new Error(`the Aztec tip stayed in epoch ${epoch} after 20 transfers`)
	}

	const balanceOf = (who: Address) => chain.readContract({ address: m.pool.asset, abi: erc20Abi, functionName: "balanceOf", args: [who] })

	const timed = async <T>(id: string, f: () => Promise<T>): Promise<T> => {
		const t0 = performance.now()
		try {
			return await f()
		} finally {
			timings[id] = Math.round(performance.now() - t0)
			// At once, not only in the file's summary: a case that runs out of time still says how far it got.
			console.log(`[timed] ${id}: ${timings[id]} ms`)
		}
	}

	return {
		m,
		seed,
		chain,
		dev,
		client,
		clientWith,
		bridged,
		bridgedFrom,
		claimed,
		ragequit,
		unshield: (holder: Holder, label: bigint, amount: bigint) => unshieldOn(m, dev(), holder, label, amount),
		until,
		intoLaterEpoch,
		balanceOf,
		timed,
		...reads(m),
	}
}
