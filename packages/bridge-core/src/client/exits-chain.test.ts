import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { DomainSeparator } from "@aztec-labs/constants"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { EventSelector } from "@aztec-labs/stdlib/abi"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { computeL2ToL1MessageHash, computeLogTag } from "@aztec-labs/stdlib/hash"
import { MAX_LOGS_PER_TAG } from "@aztec-labs/stdlib/interfaces/api-limit"
import { Tag } from "@aztec-labs/stdlib/logs"
import {
	computeCheckpointOutHash,
	computeEpochOutHash,
	computeL2ToL1MembershipWitnessFromMessagesInEpoch,
} from "@aztec-labs/stdlib/messaging"
import { TxHash, TxStatus } from "@aztec-labs/stdlib/tx"
import { OutboxAbi } from "@aztec-foundation/l1-artifacts/OutboxAbi"
import { type CosignExitV2, exitIdOf } from "@pp/bridge-spec/cosign"
import vectors from "@pp/bridge-spec/vectors/v1.json" with { type: "json" }
import {
	type Address,
	createWalletClient,
	custom,
	decodeFunctionData,
	defineChain,
	encodeFunctionResult,
	getAddress,
	type Hash,
	type Hex,
	hexToBigInt,
	isAddressEqual,
	numberToHex,
	parseAbi,
	toHex,
	UserRejectedRequestError,
} from "viem"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { DEPLOYMENT, expectSeedFor, HUB, payeeOf, PORTAL, SENDER } from "../test/client-fakes"
import { l1Reader } from "./bridge-client"
import type { ClientDeployment } from "./deployment"
import { type Anchoring, type EffectPin, PinHeaderMissingError } from "../chain/tx-effect"
import { BridgeClientError } from "./errors"
import { exitState, exitStatus } from "./exits"
import {
	assertExitPayee,
	byTransaction,
	type Cosign,
	type ExitContext,
	exitCosignerOf,
	exitMessageHash,
	exitReads,
	exitTicketEvents,
	exitTickets,
	exitTicketsInTx,
	ragequitPayload,
	settle,
	type TicketEvent,
	walletSend,
} from "./exits-chain"
import { PROCESSOR_PORTAL_ABI } from "../factory-abi"
import { MAX_SETTLES, MULTICALL3 } from "./multicall"
import { sponsoredFpcAddress } from "./payload"
import { FinalWindows } from "./final-windows"
import { PolicySignerRefused, SignerUnreachable } from "./policy-signer"
import { SettleRequestError } from "./settle-request-error"
import { settleBatch, settleBatchGas } from "./settle-batch"
import type { ExitTicket } from "./types"

const TOKEN = toHex(7n, { size: 32 })
const OTHER_TOKEN = toHex(8n, { size: 32 })
const D: ClientDeployment = { ...DEPLOYMENT, token: TOKEN, outbox: "0x00000000000000000000000000000000000000b4" }
const TEE = getAddress("0x00000000000000000000000000000000000007ee")
const ROLLUP = getAddress("0x00000000000000000000000000000000000001a2")
const ROLLUP_READS = parseAbi([
	"function getProvenCheckpointNumber() view returns (uint256)",
	"function archiveAt(uint256) view returns (bytes32)",
])
const PROVEN = 5n
const ARCHIVE = toHex(0xa2c5n, { size: 32 })
const SIG = toHex(0x51n, { size: 65 })

// Exit contents come from the shared v1 vectors, never from this package's own encoder.
const RQ = vectors.ragequit[0]!
const OUT = vectors.out[0]!
const OUT_ELSEWHERE = vectors.out.find((v) => v.payee !== OUT.payee && BigInt(v.payee) > 1n)!

/** The signatures the hub's events carry on bridge-v1, written out so a layout change fails here. */
const SIGNATURES = { ragequit: "RagequitTicket((Field),(Field),u128,Field)", public: "PublicExitTicket((Field),(Field),u128)" }

const toPortal = (content: string) =>
	computeL2ToL1MessageHash({
		l2Sender: AztecAddress.fromStringUnsafe(HUB),
		l1Recipient: EthAddress.fromString(PORTAL),
		content: new Fr(BigInt(content)),
		rollupVersion: new Fr(D.rollupVersion),
		chainId: new Fr(D.chainId),
	})

/** One `ExitSettled`; `blockHash` defaults to the canonical header's at `block`. */
type Settled = {
	exitId: Hex
	epoch: bigint
	leafId: bigint
	tx: Hash
	block: bigint
	blockHash?: Hash | null
	payee: Address
	amount: bigint
	label: bigint
}

/** The event the portal emits when it settles `t` at `w`. */
const settledFor = (t: ExitTicket, w: { epoch: bigint; leafId: bigint }, tx: Hash, block: bigint): Settled => ({
	exitId: exitIdOf(t.l2TxHash, t.messageIndexInTx),
	epoch: w.epoch,
	leafId: w.leafId,
	tx,
	block,
	payee: t.payee,
	amount: t.amount,
	label: t.kind === "ragequit" ? t.label : 0n,
})

const TIP_HASH = toHex(0x7en, { size: 32 })
const FINAL_HASH = toHex(0xf1n, { size: 32 })
const zeroHash = toHex(0n, { size: 32 })
const TX_A = toHex(0xaan, { size: 32 })
const TX_B = toHex(0xbbn, { size: 32 })
const TX_C = toHex(0xc7n, { size: 32 })
const TX_D = toHex(0xd8n, { size: 32 })

/**
 * One epoch, one checkpoint, two blocks. Block 5's transaction A ragequits under the deployment's
 * token and another token; block 6's transaction B holds two identical public exits around a third
 * to another payee. With `twin`, block 7's transaction C holds one more exit identical to B's first.
 */
/**
 * `split` puts each block in a checkpoint of its own, all in one epoch. With `alone`, A holds only an exit
 * identical to C's, so their checkpoints have equal out hashes; with `emptyAfter`, block 8's transaction D
 * sends no message. With `quartet`, C holds two exits identical to B's first, each with its ticket event. With
 * `stray`, A also emits a public exit ticket that no message of A carries.
 */
async function world(
	o: { twin?: boolean; split?: boolean; alone?: boolean; emptyAfter?: boolean; quartet?: boolean; stray?: boolean } = {},
) {
	const messages: Record<Hex, Fr[]> = {
		[TX_A]: o.alone ? [toPortal(OUT.content)] : [toPortal(RQ.content), Fr.random()],
		[TX_B]: [toPortal(OUT.content), toPortal(OUT_ELSEWHERE.content), toPortal(OUT.content)],
		...(o.twin ? { [TX_C]: [toPortal(OUT.content)] } : {}),
		...(o.quartet ? { [TX_C]: [toPortal(OUT.content), toPortal(OUT.content)] } : {}),
		...(o.emptyAfter ? { [TX_D]: [] } : {}),
	}
	const blocks: Record<Hex, number> = {
		[TX_A]: 5,
		[TX_B]: 6,
		...(o.twin || o.quartet ? { [TX_C]: 7 } : {}),
		...(o.emptyAfter ? { [TX_D]: 8 } : {}),
	}
	const perBlock = Object.keys(blocks).map((tx) => [messages[tx as Hex]!])
	const inEpoch = o.split ? perBlock.map((b) => [b]) : [perBlock]
	// The Outbox's root for each count of the epoch's first checkpoints.
	const roots = inEpoch.map(
		(_, n) => computeL2ToL1MembershipWitnessFromMessagesInEpoch(inEpoch.slice(0, n + 1), messages[TX_A][0]!, 0, 0, 0, 0).root,
	)
	// Each header's epoch out hash accumulates the epoch's checkpoints through its own, as a node's does.
	const checkpoint = (i: number, startBlock: number, blockCount: number) => ({
		checkpointNumber: i + 1,
		startBlock,
		blockCount,
		checkpointOutHash: computeCheckpointOutHash(inEpoch[i]!),
		header: { epochOutHash: computeEpochOutHash(inEpoch.slice(0, i + 1)) },
	})
	const checkpoints = o.split ? perBlock.map((_, i) => checkpoint(i, 5 + i, 1)) : [checkpoint(0, 5, perBlock.length)]
	const tag = async (kind: keyof typeof SIGNATURES) =>
		new Tag(await computeLogTag((await EventSelector.fromSignature(SIGNATURES[kind])).toField(), DomainSeparator.EVENT_LOG_TAG))
	const field = (v: string | bigint) => new Fr(BigInt(v))
	const log = async (
		kind: keyof typeof SIGNATURES,
		tx: Hex,
		token: Hex,
		v: { payee: string; amount: string; label?: string },
		logIndexWithinTx: number,
	) => ({
		tag: await tag(kind),
		logData: [field(0n), field(token), field(v.payee), field(v.amount), ...(v.label ? [field(v.label)] : [])],
		blockNumber: blocks[tx]!,
		blockHash: toHex(blocks[tx]!, { size: 32 }),
		txHash: TxHash.fromString(tx),
		txIndexWithinBlock: 0,
		logIndexWithinTx,
	})
	const logs = [
		await log("ragequit", TX_A, TOKEN, RQ, 0),
		await log("ragequit", TX_A, OTHER_TOKEN, RQ, 1),
		...(o.stray ? [await log("public", TX_A, TOKEN, OUT, 2)] : []),
		await log("public", TX_B, TOKEN, OUT, 0),
		await log("public", TX_B, TOKEN, OUT_ELSEWHERE, 1),
		await log("public", TX_B, TOKEN, OUT, 2),
		...(o.quartet ? [await log("public", TX_C, TOKEN, OUT, 0), await log("public", TX_C, TOKEN, OUT, 1)] : []),
	]
	type Position = { blockNumber: number; txIndexWithinBlock: number; logIndexWithinTx: number }
	const after = (a: Position, b: Position) =>
		a.blockNumber !== b.blockNumber
			? a.blockNumber > b.blockNumber
			: a.txIndexWithinBlock !== b.txIndexWithinBlock
				? a.txIndexWithinBlock > b.txIndexWithinBlock
				: a.logIndexWithinTx > b.logIndexWithinTx
	const state = {
		posted: false,
		/** The first L1 block whose Outbox holds the posted roots. */
		postedAt: 0n,
		/** L1's finalized block; the head when unset. */
		l1Final: undefined as bigint | undefined,
		/** What each next finalized-header read answers before `l1Final` does: a lagging replica's block, or null for none served. */
		finalReads: [] as (bigint | null)[],
		/** Once posted, how many of the epoch's first checkpoints the Outbox's highest root covers. */
		provenCheckpoints: Number.POSITIVE_INFINITY,
		/** The Outbox holds roots for another epoch's messages than the node serves. */
		foreignRoots: false,
		head: 300n,
		cachedHead: undefined as bigint | undefined,
		/** How far the reader's backend trails the one that serves receipts, at each next latest-header read; then 0. */
		lags: [] as bigint[],
		/** The head each latest-header read answered. */
		latest: [] as bigint[],
		/** Bumping it replaces every header: a reorg. */
		fork: 0n,
		/** Reorg as an Outbox read is answered, between a decision's pin and its re-check. */
		reorgOnCall: false,
		/** The block each Outbox read named. */
		calls: [] as unknown[],
		/** The block each co-signature read (portal, rollup) named. */
		cosignCalls: [] as unknown[],
		consumed: new Set<string>(),
		/** The exit ids the portal has paid. */
		paid: new Set<Hex>(),
		/** Whether each listed transaction's effect stands at the listing's anchor. */
		anchoring: "ok" as Anchoring,
		settled: [] as Settled[],
		/** The Aztec node's finalized block and its latest, which every ticket event read is anchored at. */
		finalized: 0,
		tip: 1_000,
		/** The most logs one page of the node holds. */
		pageSize: MAX_LOGS_PER_TAG,
	}
	const hashOf = (n: bigint) => toHex(n + (state.fork << 64n), { size: 32 })
	const node = {
		getPublicLogsByTags: vi.fn(
			async (q: { tags: (Tag | { tag: Tag; afterLog: Position })[]; fromBlock?: number; toBlock?: number }) => {
				const t = q.tags[0]!
				const [tag, from] = "afterLog" in t ? [t.tag, t.afterLog] : [t, undefined]
				const inRange = logs.filter(
					(l) =>
						l.tag.equals(tag) &&
						l.blockNumber >= (q.fromBlock ?? 0) &&
						l.blockNumber < (q.toBlock ?? Infinity) &&
						(!from || after(l, from)),
				)
				return [inRange.slice(0, state.pageSize)]
			},
		),
		// The node leaves the effect out unless asked for it.
		getTxReceipt: vi.fn(async (h: TxHash, o?: { includeTxEffect?: boolean }) => {
			const tx = h.toString() as Hex
			const msgs = messages[tx]
			if (!msgs) return { status: TxStatus.DROPPED, txHash: h }
			return {
				status: TxStatus.PROPOSED,
				txHash: h,
				epochNumber: 1,
				blockNumber: blocks[tx],
				blockHash: toHex(blocks[tx]!, { size: 32 }),
				txIndexInBlock: 0,
				...(o?.includeTxEffect ? { txEffect: { txHash: h, l2ToL1Msgs: msgs } } : {}),
			}
		}),
		getL2ToL1Messages: vi.fn(async () => inEpoch),
		// One transaction per block; the block's hash is the one its receipts and logs name, and its
		// body comes only when asked for, as a node's does.
		getBlock: vi.fn(async (n: number, opts?: { includeTransactions?: boolean }) => {
			const tx = (Object.keys(blocks) as Hex[]).find((h) => blocks[h] === n)
			return {
				number: n,
				checkpointNumber: o.split ? n - 4 : 1,
				indexWithinCheckpoint: o.split ? 0 : n - 5,
				hash: { toString: () => toHex(n, { size: 32 }) },
				...(opts?.includeTransactions ? { body: { txEffects: tx ? [{ txHash: TxHash.fromString(tx) }] : [] } } : {}),
			}
		}),
		getCheckpointsData: vi.fn(async (_q: unknown) => checkpoints),
		getChainTips: vi.fn(async () => ({
			proposed: { number: state.tip, hash: TIP_HASH },
			finalized: {
				block: { number: state.finalized, hash: state.finalized === state.tip ? TIP_HASH : FINAL_HASH },
				checkpoint: { number: 1, hash: zeroHash },
			},
		})),
	}
	const zero = toHex(0n, { size: 32 })
	const finalized = () => (state.finalReads.length > 0 ? state.finalReads.shift()! : (state.l1Final ?? state.head))
	const header = ([tag]: readonly unknown[]) => {
		const n = tag === "latest" ? state.head - (state.lags.shift() ?? 0n) : tag === "finalized" ? finalized() : hexToBigInt(tag as Hex)
		if (n === null) return null
		if (tag === "latest") state.latest.push(n)
		return n > state.head ? null : { number: numberToHex(n), hash: hashOf(n) }
	}
	const cosignRead = (to: Address, data: Hex) => {
		if (isAddressEqual(to, PORTAL)) {
			const { functionName } = decodeFunctionData({ abi: PROCESSOR_PORTAL_ABI, data })
			if (functionName === "TEE_REGISTRY") return encodeFunctionResult({ abi: PROCESSOR_PORTAL_ABI, functionName, result: TEE })
			if (functionName === "ROLLUP") return encodeFunctionResult({ abi: PROCESSOR_PORTAL_ABI, functionName, result: ROLLUP })
			throw new Error(`unexpected ${functionName}`)
		}
		const { functionName, args } = decodeFunctionData({ abi: ROLLUP_READS, data })
		if (functionName === "getProvenCheckpointNumber") return encodeFunctionResult({ abi: ROLLUP_READS, functionName, result: PROVEN })
		if (args?.[0] !== PROVEN) throw new Error(`archiveAt(${args?.[0]}), not the proven checkpoint`)
		return encodeFunctionResult({ abi: ROLLUP_READS, functionName, result: ARCHIVE })
	}
	/** The portal's `exitPaid`, read as a decision's own state read; `undefined` for any other call. */
	const paidRead = (to: Address, data: Hex, block: unknown) => {
		const read = isAddressEqual(to, PORTAL) ? decodeFunctionData({ abi: PROCESSOR_PORTAL_ABI, data }) : undefined
		if (read?.functionName !== "exitPaid") return undefined
		state.calls.push(block)
		if (state.reorgOnCall) state.fork += 1n
		const [id] = read.args as [Hex]
		return encodeFunctionResult({ abi: PROCESSOR_PORTAL_ABI, functionName: "exitPaid", result: state.paid.has(id) })
	}
	const outbox = ([{ to, data }, block]: readonly unknown[] & [{ to: Address; data: Hex }, unknown]) => {
		const paid = paidRead(to, data, block)
		if (paid) return paid
		if (isAddressEqual(to, PORTAL) || isAddressEqual(to, ROLLUP)) {
			state.cosignCalls.push(block)
			return cosignRead(to, data)
		}
		state.calls.push(block)
		if (state.reorgOnCall) state.fork += 1n
		if (to !== D.outbox) throw new Error(`unexpected call to ${to}`)
		const { functionName, args } = decodeFunctionData({ abi: OutboxAbi, data })
		if (functionName === "getRoots") {
			const at = hexToBigInt((block as { blockHash: Hex }).blockHash) - (state.fork << 64n)
			const held = Array.from({ length: 32 }, (_, i) =>
				state.posted && at >= state.postedAt && roots[i] && i < state.provenCheckpoints
					? state.foreignRoots
						? toHex(0xf0f0n, { size: 32 })
						: roots[i].toString()
					: zero,
			) as Hex[]
			return encodeFunctionResult({ abi: OutboxAbi, functionName, result: held as never })
		}
		if (functionName !== "hasMessageBeenConsumedAtEpoch") throw new Error(`unexpected ${functionName}`)
		return encodeFunctionResult({ abi: OutboxAbi, functionName, result: state.consumed.has(`${args[0]}:${args[1]}`) })
	}
	const reader = {
		// viem's `getBlockNumber` can serve an older head at any `cacheTime` (its cache, or another
		// caller's request in flight); here the first head it saw never moves.
		getBlockNumber: async () => {
			state.cachedHead ??= state.head
			return state.cachedHead
		},
		request: vi.fn(async ({ method, params }: { method: string; params: readonly unknown[] }) => {
			if (method === "eth_getBlockByNumber") return header(params)
			if (method === "eth_call") return outbox(params as Parameters<typeof outbox>[0])
			throw new Error(`unexpected ${method}`)
		}),
		getLogs: vi.fn(async (q: { address: Address; args: { exitId: Hex }; fromBlock: bigint; toBlock: bigint }) =>
			state.settled
				.filter((s) => q.address === PORTAL && s.exitId === q.args.exitId && s.block >= q.fromBlock && s.block <= q.toBlock)
				.map((s) => ({
					args: { payee: s.payee, amount: s.amount, label: s.label, exitId: s.exitId, epoch: s.epoch, leafId: s.leafId },
					transactionHash: s.tx,
					blockNumber: s.block,
					blockHash: s.blockHash === undefined ? hashOf(s.block) : s.blockHash,
					removed: false,
				})),
		),
		simulateContract: vi.fn(async (_call: unknown) => ({})),
		waitForTransactionReceipt: vi.fn(async ({ hash }: { hash: Hash }) => ({
			status: "success",
			transactionHash: hash,
			blockNumber: state.settled.find((s) => s.tx === hash)?.block,
		})),
	}
	// The portal settles a leaf once: consume at (epoch, 2^|path| + leafIndex), then ExitSettled under the cosign's exit id.
	const writeContract = vi.fn(async (call: { functionName: string; args: readonly unknown[] }) => {
		const path = call.args.at(-2) as Hex[]
		const leafId = 2n ** BigInt(path.length) + (call.args.at(-3) as bigint)
		const epochOf = call.args.at(-5) as bigint
		const { exitId } = call.args.at(-1) as Cosign
		const [payee, amount, label] = call.args as [Address, bigint, bigint]
		const tx = toHex(0xe0n + BigInt(state.settled.length), { size: 32 })
		state.head += 1n
		state.consumed.add(`${epochOf}:${leafId}`)
		state.paid.add(exitId)
		const paid = { payee, amount, label: call.functionName === "settleRagequit" ? label : 0n }
		state.settled.push({ exitId, epoch: epochOf, leafId, tx, block: state.head, ...paid })
		return tx
	})
	const l1 = { account: { address: SENDER, type: "json-rpc" }, chain: undefined, getChainId: vi.fn(async () => 31337), writeContract }
	const cosigner = { signExit: vi.fn(async (_c: unknown) => SIG) }
	const timing = { receiptTimeoutMs: 1_000, pollingIntervalMs: 1 }
	const effects = {
		anchored: vi.fn(async (_pin: EffectPin, _tx: TxHash, _r: unknown) => state.anchoring),
		ancestor: vi.fn(async (_pin: EffectPin, _hash: unknown) => ({ getBlockNumber: () => state.finalized }) as never),
	}
	const c = { deployment: D, reader, node, timing, cosigner, effects } as unknown as ExitContext
	return { c, state, node, reader, l1: l1 as never, writeContract, cosigner, effects }
}

const status = (c: ExitContext, t: ExitTicket) => exitStatus(exitReads(c), t)
const batching = (c: ExitContext): ExitContext => ({ ...c, deployment: { ...c.deployment, maxBatch: 4 } })
/** The settle path's decision, which also finds the settling transaction. */
const decided = async (c: ExitContext, t: ExitTicket) => (await exitState(exitReads(c), t)).status

const NOT_FOUND = { code: -32001, message: "block not found: 0x12c" }

/** A loopback JSON-RPC endpoint that gives every request `answer(method)` and records each method. */
async function endpoint(answer: (method: string) => object) {
	const methods: string[] = []
	const server = createServer((req, res) => {
		let body = ""
		req.on("data", (chunk) => {
			body += chunk
		})
		req.on("end", () => {
			const { id, method } = JSON.parse(body) as { id: number; method: string }
			methods.push(method)
			res.setHeader("content-type", "application/json")
			res.end(JSON.stringify({ jsonrpc: "2.0", id, ...answer(method) }))
		})
	})
	await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok))
	onTestFinished(() => new Promise<void>((ok) => server.close(() => ok())))
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, methods }
}

const witnessOf = async (c: ExitContext, t: ExitTicket) => {
	const reads = exitReads(c)
	return reads.witness(t, await reads.pin())
}

/** What the portal's settle of `t` at `w`'s leaf leaves behind, without its event. */
const paidAt = (state: { consumed: Set<string>; paid: Set<Hex> }, t: ExitTicket, w: { epoch: bigint; leafId: bigint }) => {
	state.consumed.add(`${w.epoch}:${w.leafId}`)
	state.paid.add(exitIdOf(t.l2TxHash, t.messageIndexInTx))
}

describe("exit tickets", () => {
	it("reads each transaction's messages only from an effect that stands at the listing's anchor, and skips an event no message carries", async () => {
		const { c, state, effects } = await world({ stray: true })
		const listed = await exitTickets(c, {})
		expect(listed.filter((t) => t.l2TxHash === TX_A).map((t) => t.kind)).toEqual(["ragequit"])
		expect(effects.anchored).toHaveBeenCalledWith({ number: state.tip, hash: TIP_HASH }, TxHash.fromString(TX_A), expect.anything())
		state.anchoring = "not_in_block"
		await expect(exitTickets(c, {})).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
		// A node with no header for the anchor is inconsistent; any other failure of the proof is passed on as it is.
		state.anchoring = "ok"
		effects.anchored.mockRejectedValueOnce(new PinHeaderMissingError(state.tip))
		await expect(exitTickets(c, {})).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
		const down = new Error("node unreachable")
		effects.anchored.mockRejectedValueOnce(down)
		await expect(exitTickets(c, {})).rejects.toBe(down)
	})

	it("decodes both ticket events as the hub emits them, keeps the deployment's token, and gives each identical exit its own message", async () => {
		const { c } = await world()
		const ragequit = { kind: "ragequit", token: TOKEN, payee: getAddress(RQ.payee), amount: BigInt(RQ.amount), label: BigInt(RQ.label) }
		const out = { kind: "public", token: TOKEN, payee: getAddress(OUT.payee), amount: BigInt(OUT.amount) }
		expect(await exitTickets(c, {})).toEqual([
			{ ...ragequit, l2TxHash: TX_A, messageIndexInTx: 0 },
			{ ...out, l2TxHash: TX_B, messageIndexInTx: 0 },
			{
				kind: "public",
				token: TOKEN,
				payee: getAddress(OUT_ELSEWHERE.payee),
				amount: BigInt(OUT_ELSEWHERE.amount),
				l2TxHash: TX_B,
				messageIndexInTx: 1,
			},
			{ ...out, l2TxHash: TX_B, messageIndexInTx: 2 },
		])
		expect(await exitTickets(c, { payee: getAddress(OUT.payee), fromBlock: 6n })).toEqual([
			{ ...out, l2TxHash: TX_B, messageIndexInTx: 0 },
			{ ...out, l2TxHash: TX_B, messageIndexInTx: 2 },
		])
	})

	it("starts at fromBlock, orders tickets by block whichever event kind came first, and refuses a transaction read without its effect", async () => {
		const { c, node } = await world()
		expect((await exitTickets(c, { fromBlock: 6n })).map((t) => t.l2TxHash)).toEqual([TX_B, TX_B, TX_B])
		const read = node.getPublicLogsByTags.getMockImplementation()!
		node.getPublicLogsByTags.mockImplementation(async (q) =>
			(await read(q)).map((page) => page.map((l) => ({ ...l, blockNumber: l.blockNumber === 5 ? 7 : l.blockNumber }))),
		)
		const receipt = node.getTxReceipt.getMockImplementation()!
		node.getTxReceipt.mockImplementation(async (h, o) => {
			const r = await receipt(h, o)
			return { ...r, ...("blockNumber" in r && r.blockNumber === 5 ? { blockNumber: 7 } : {}) } as never
		})
		expect((await exitTickets(c, {})).map((t) => t.l2TxHash)).toEqual([TX_B, TX_B, TX_B, TX_A])
		node.getTxReceipt.mockImplementationOnce(async (h) => ({ status: TxStatus.PROPOSED, txHash: h }) as never)
		await expect(exitTickets(c, {})).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
	})

	it("takes its tip and finalized block from one chain-tips answer, anchors every event page at that tip, and counts as final only what the read covers", async () => {
		const { c, node, state } = await world()
		state.finalized = 6
		state.tip = 5
		const { events, finalized } = await exitTicketEvents(c, {})
		expect([events.map((e) => e.tx), finalized, node.getChainTips.mock.calls.length]).toEqual([[TX_A], 5, 1])
		const anchors = (
			node.getPublicLogsByTags.mock.calls as unknown as [{ referenceBlock: { number: number; hash: unknown }; toBlock: number }][]
		).map(([q]) => [q.referenceBlock.number, q.referenceBlock.hash?.toString(), q.toBlock])
		expect(anchors).toEqual([
			[5, TIP_HASH, 6],
			[5, TIP_HASH, 6],
			[5, TIP_HASH, 6],
		])
		state.tip = 6
		expect((await exitTicketEvents(c, {})).finalized).toBe(6)
		node.getChainTips.mockResolvedValueOnce({ proposed: { number: 6, hash: TIP_HASH } } as never)
		await expect(exitTicketEvents(c, {})).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
	})

	it("anchors an event the finalized block holds at that block, so a reorg of the listing's tip leaves it readable", async () => {
		const { c, state, effects, node } = await world()
		state.finalized = 5
		const { events } = await exitTicketEvents(c, {})
		const [final, tip] = [
			{ number: 5, hash: FINAL_HASH },
			{ number: state.tip, hash: TIP_HASH },
		]
		expect(events.map((e) => [e.tx, e.anchor])).toEqual([
			[TX_A, final],
			[TX_B, tip],
			[TX_B, tip],
			[TX_B, tip],
		])
		expect(effects.ancestor).toHaveBeenCalledWith(tip, expect.objectContaining({}))
		expect(effects.ancestor.mock.calls[0]![1]!.toString()).toBe(FINAL_HASH)
		effects.anchored.mockImplementation(async (pin: EffectPin) => (pin.hash === TIP_HASH ? "not_ancestor" : "ok"))
		const [[tx, group]] = byTransaction(events) as [[Hex, TicketEvent[]]]
		expect((await exitTicketsInTx(c, tx, group)).map((t) => t.kind)).toEqual(["ragequit"])
		// A finalized block the tip's archive does not hold, one at another height, the tip's height under another
		// hash, or one named without its hash, is no finalized block of the tip's branch.
		effects.ancestor.mockResolvedValueOnce("absent" as never)
		await expect(exitTicketEvents(c, {})).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
		effects.ancestor.mockResolvedValueOnce({ getBlockNumber: () => 4 } as never)
		await expect(exitTicketEvents(c, {})).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
		effects.ancestor.mockRejectedValueOnce(new PinHeaderMissingError(state.tip))
		await expect(exitTicketEvents(c, {})).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
		const tips = (finalized: { number: number; hash: string }) => ({
			proposed: { number: state.tip, hash: TIP_HASH },
			finalized: { block: finalized, checkpoint: { number: 1, hash: zeroHash } },
		})
		node.getChainTips.mockResolvedValueOnce(tips({ number: state.tip, hash: FINAL_HASH }) as never)
		await expect(exitTicketEvents(c, {})).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
		// Even when the listing holds no event, as for a payee with none.
		node.getChainTips.mockResolvedValueOnce(tips({ number: state.tip, hash: FINAL_HASH }) as never)
		await expect(exitTicketEvents(c, { payee: "0x000000000000000000000000000000000000dEaD" })).rejects.toMatchObject({
			code: "RPC_INCONSISTENT",
		})
		node.getChainTips.mockResolvedValueOnce(tips({ number: 5, hash: "" }) as never)
		await expect(exitTicketEvents(c, {})).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
	})

	it("anchors a second page of events as it anchors the first", async () => {
		const { c, node } = await world()
		const read = node.getPublicLogsByTags.getMockImplementation()!
		node.getPublicLogsByTags.mockImplementationOnce(async (q) => {
			const [page] = await read(q)
			const full = Array.from({ length: MAX_LOGS_PER_TAG }, (_, i) => ({ ...page![0]!, txIndexWithinBlock: 0, logIndexWithinTx: i }))
			return [full]
		})
		await exitTicketEvents(c, {})
		const calls = node.getPublicLogsByTags.mock.calls as unknown as [{ referenceBlock: { number: number }; toBlock: number }][]
		expect(calls.length).toBe(4)
		for (const [q] of calls) expect([q.referenceBlock.number, q.toBlock]).toEqual([1_000, 1_001])
	})

	it("lists every ticket from a node whose pages are shorter than aztec.js's, ending each kind only at an empty page", async () => {
		const { c, state, node } = await world()
		state.pageSize = 1
		expect((await exitTickets(c, {})).map((t) => [t.l2TxHash, t.messageIndexInTx])).toEqual([
			[TX_A, 0],
			[TX_B, 0],
			[TX_B, 1],
			[TX_B, 2],
		])
		// Two ragequit logs and three public ones, a page each, then one empty page per kind.
		expect(node.getPublicLogsByTags).toHaveBeenCalledTimes(7)
	})

	it("refuses a page of events that does not move past the cursor it was asked after", async () => {
		const { c, node } = await world()
		const read = node.getPublicLogsByTags.getMockImplementation()!
		node.getPublicLogsByTags.mockImplementation(async (q) => read({ ...q, tags: q.tags.map((t) => ("tag" in t ? t.tag : t)) }))
		await expect(exitTickets(c, {})).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
	})

	it("refuses a page of events holding a log outside the blocks it asked for", async () => {
		const { c, node, state } = await world()
		state.tip = 5
		const read = node.getPublicLogsByTags.getMockImplementation()!
		node.getPublicLogsByTags.mockImplementation(async (q) => read({ ...q, toBlock: undefined }))
		await expect(exitTickets(c, {})).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
		node.getPublicLogsByTags.mockImplementation(async (q) => read({ ...q, fromBlock: undefined }))
		await expect(exitTickets(c, { fromBlock: 6n })).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
	})

	it("refuses a transaction's receipt from another block than its events", async () => {
		const { c, node } = await world()
		const read = node.getTxReceipt.getMockImplementation()!
		node.getTxReceipt.mockImplementation(async (h, o) => ({ ...(await read(h, o)), blockHash: toHex(0x99n, { size: 32 }) }) as never)
		await expect(exitTickets(c, {})).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
	})

	it("refuses a transaction's receipt that names another transaction, or another block number than its events", async () => {
		const { c, node } = await world()
		const read = node.getTxReceipt.getMockImplementation()!
		const other = TxHash.fromString(toHex(0xccn, { size: 32 }))
		const lies = [
			async (h: TxHash, o?: { includeTxEffect?: boolean }) => ({ ...(await read(h, o)), txHash: other }),
			async (h: TxHash, o?: { includeTxEffect?: boolean }) => {
				const r = (await read(h, o)) as { txEffect: object }
				return { ...r, txEffect: { ...r.txEffect, txHash: other } }
			},
			async (h: TxHash, o?: { includeTxEffect?: boolean }) => ({ ...(await read(h, o)), blockNumber: 9 }),
		]
		for (const lie of lies) {
			node.getTxReceipt.mockImplementation(lie as never)
			await expect(exitTickets(c, {})).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
		}
	})

	it("refuses a ticket's witness from a receipt that names another transaction", async () => {
		const { c, state, node } = await world()
		state.posted = true
		const [ragequit] = await exitTickets(c, {})
		const read = node.getTxReceipt.getMockImplementation()!
		const other = TxHash.fromString(toHex(0xccn, { size: 32 }))
		node.getTxReceipt.mockImplementationOnce(async (h, o) => ({ ...(await read(h, o)), txHash: other }) as never)
		await expect(status(c, ragequit!)).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
		node.getTxReceipt.mockImplementationOnce(async (h, o) => {
			const r = (await read(h, o)) as { txEffect: object }
			return { ...r, txEffect: { ...r.txEffect, txHash: other } } as never
		})
		await expect(status(c, ragequit!)).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
		expect(await status(c, ragequit!)).toBe("ready")
	})

	it("refuses a witness built where the receipt puts the ticket at another transaction's identical exit, names another block hash or the block comes without its body, and reads proving while no root covers it", async () => {
		const { c, state, node } = await world({ twin: true })
		state.posted = true
		const out = { kind: "public", token: TOKEN, payee: getAddress(OUT.payee), amount: BigInt(OUT.amount) } as const
		const twin: ExitTicket = { ...out, l2TxHash: TX_C, messageIndexInTx: 0 }
		const [honest, first] = await Promise.all([witnessOf(c, twin), witnessOf(c, { ...out, l2TxHash: TX_B, messageIndexInTx: 0 })])
		expect(honest?.leafId).not.toBe(first?.leafId)
		const read = node.getTxReceipt.getMockImplementation()!
		const block = node.getBlock.getMockImplementation()!
		for (const disagree of [
			// C's own hash and effect, at B's position: B's first message is identical to C's.
			() =>
				node.getTxReceipt.mockImplementation(async (h, o) => {
					const r = await read(h, o)
					return (h.toString() === TX_C ? { ...r, blockNumber: 6, blockHash: toHex(6, { size: 32 }) } : r) as never
				}),
			() =>
				node.getTxReceipt.mockImplementation(
					async (h, o) => ({ ...(await read(h, o)), blockHash: toHex(0x99n, { size: 32 }) }) as never,
				),
			() => node.getBlock.mockImplementation(async (n) => block(n)),
		]) {
			disagree()
			state.posted = true
			await expect(witnessOf(c, twin)).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
			state.posted = false
			expect(await status(c, twin)).toBe("proving")
			node.getTxReceipt.mockImplementation(read)
			node.getBlock.mockImplementation(block)
		}
		state.posted = true
		expect((await witnessOf(c, twin))?.leafId).toBe(honest?.leafId)
	})

	it("refuses a witness built from a checkpoint list out of order, with a gap, a repeat or missing its first, or a block outside its checkpoint, reads proving while no root covers it, and keeps an honest one", async () => {
		const { c, state, node } = await world({ twin: true, split: true })
		state.posted = true
		const out = { kind: "public", token: TOKEN, payee: getAddress(OUT.payee), amount: BigInt(OUT.amount) } as const
		const twin: ExitTicket = { ...out, l2TxHash: TX_C, messageIndexInTx: 0 }
		const [honest, first] = await Promise.all([witnessOf(c, twin), witnessOf(c, { ...out, l2TxHash: TX_B, messageIndexInTx: 0 })])
		expect([honest?.leafId, first?.leafId].every((id) => id !== undefined) && honest?.leafId !== first?.leafId).toBe(true)
		const served = await node.getCheckpointsData({})
		const cp = (n: number, startBlock = 4 + n, blockCount = 1) => ({ ...served[n - 1]!, startBlock, blockCount })
		// Each list would put C's checkpoint where B's identical exit sits, or its block where it is not: C's
		// block 7 below its checkpoint's first block, at index 1 where the node says 0, or past its blocks. The
		// fourth repeats a checkpoint past C's, which only the numbering check refuses.
		for (const list of [
			[cp(1), cp(3), cp(2)],
			[cp(1), cp(3)],
			[cp(1), cp(3), cp(3)],
			[cp(1), cp(2), cp(3), cp(3)],
			[cp(2), cp(3)],
			[cp(1), cp(2), cp(3, 8)],
			[cp(1), cp(2), cp(3, 6, 2)],
			[cp(1), cp(2), cp(3, 7, 0)],
		]) {
			state.posted = true
			node.getCheckpointsData.mockResolvedValueOnce(list as never)
			await expect(witnessOf(c, twin)).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
			state.posted = false
			node.getCheckpointsData.mockResolvedValueOnce(list as never)
			expect(await status(c, twin)).toBe("proving")
		}
		state.posted = true
		expect((await witnessOf(c, twin))?.leafId).toBe(honest?.leafId)
	})

	it("reads a witness whose build fails on reads that disagree as inconsistent, never as proving", async () => {
		const { c, state, node } = await world({ twin: true, split: true })
		state.posted = true
		const out = { kind: "public", token: TOKEN, payee: getAddress(OUT.payee), amount: BigInt(OUT.amount) } as const
		const inC: ExitTicket = { ...out, l2TxHash: TX_C, messageIndexInTx: 0 }
		const [first, ...rest] = (await node.getL2ToL1Messages()) as Fr[][][][]
		// The first checkpoint's messages unlike its out hash and the Outbox's root, so the SDK's root check throws.
		const altered = [[[[...first![0]![0]!, Fr.random()]]], ...rest]
		node.getL2ToL1Messages.mockResolvedValueOnce(altered as never)
		await expect(witnessOf(c, inC)).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
		node.getL2ToL1Messages.mockResolvedValueOnce(altered as never)
		await expect(status(c, inC)).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
	})

	// Each case is a node's list that would point the SDK at a leaf other than the ticket's; with a root to
	// build against, either the reads disagree or the SDK finds no such message there, and without one the
	// ticket reads proving. Never a witness.
	it("refuses a witness at an earlier identical lone exit when the checkpoint list misses the epoch's first ones", async () => {
		const { c, state, node } = await world({ twin: true, split: true, alone: true })
		const out = { kind: "public", token: TOKEN, payee: getAddress(OUT.payee), amount: BigInt(OUT.amount) } as const
		const inC: ExitTicket = { ...out, l2TxHash: TX_C, messageIndexInTx: 0 }
		const served = await node.getCheckpointsData({})
		// Only C's checkpoint: the SDK builds at index 0, A's checkpoint, whose out hash equals C's.
		for (const posted of [true, false]) {
			state.posted = posted
			node.getCheckpointsData.mockResolvedValueOnce(served.slice(2) as never)
			const read = posted ? expect(witnessOf(c, inC)).rejects : expect(status(c, inC)).resolves
			await (posted ? read.toMatchObject({ code: "RPC_INCONSISTENT" }) : read.toBe("proving"))
		}
	})

	it("refuses a witness at the next checkpoint's identical exit when the checkpoint list starts one early", async () => {
		const { c, state, node } = await world({ twin: true, split: true, alone: true })
		const out = { kind: "public", token: TOKEN, payee: getAddress(OUT.payee), amount: BigInt(OUT.amount) } as const
		const inA: ExitTicket = { ...out, l2TxHash: TX_A, messageIndexInTx: 0 }
		const served = await node.getCheckpointsData({})
		// A's checkpoint at index 1, where B's checkpoint holds the same exit at the same place.
		const early = [{ ...served[0]!, checkpointNumber: 0, startBlock: 4 }, ...served]
		for (const posted of [true, false]) {
			state.posted = posted
			node.getCheckpointsData.mockResolvedValueOnce(early as never)
			const read = posted ? expect(witnessOf(c, inA)).rejects : expect(status(c, inA)).resolves
			await (posted ? read.toMatchObject({ code: "RPC_INCONSISTENT" }) : read.toBe("proving"))
		}
	})

	// The shift lands the ticket's checkpoint on an empty one, whose zero out hash leaves the epoch's
	// accumulated hash unchanged, so the reads agree; the SDK then finds no message at that place.
	it("keeps the SDK's failure when the checkpoint list starts one early and the next checkpoint is empty, since the reads then agree", async () => {
		const { c, state, node } = await world({ twin: true, split: true, emptyAfter: true })
		const out = { kind: "public", token: TOKEN, payee: getAddress(OUT.payee), amount: BigInt(OUT.amount) } as const
		const inC: ExitTicket = { ...out, l2TxHash: TX_C, messageIndexInTx: 0 }
		const served = await node.getCheckpointsData({})
		const early = [{ ...served[0]!, checkpointNumber: 0, startBlock: 4 }, ...served]
		for (const posted of [true, false]) {
			state.posted = posted
			node.getCheckpointsData.mockResolvedValueOnce(early as never)
			const read = posted ? expect(status(c, inC)).rejects : expect(status(c, inC)).resolves
			await (posted ? read.toThrow(/^Message at index 0 in tx does not match/) : read.toBe("proving"))
		}
	})

	it("refuses a witness from messages that end before the ticket's checkpoint, and keeps an Outbox root mismatch or read failure as it is while the lists differ only past it", async () => {
		const { c, state, node, reader } = await world({ twin: true, split: true })
		const out = { kind: "public", token: TOKEN, payee: getAddress(OUT.payee), amount: BigInt(OUT.amount) } as const
		const [inB, inC]: ExitTicket[] = [
			{ ...out, l2TxHash: TX_B, messageIndexInTx: 0 },
			{ ...out, l2TxHash: TX_C, messageIndexInTx: 0 },
		]
		const messages = (await node.getL2ToL1Messages()) as Fr[][][][]
		for (const posted of [true, false]) {
			state.posted = posted
			node.getL2ToL1Messages.mockResolvedValueOnce(messages.slice(0, 2) as never)
			const read = posted ? expect(witnessOf(c, inC)).rejects : expect(status(c, inC)).resolves
			await (posted ? read.toMatchObject({ code: "RPC_INCONSISTENT" }) : read.toBe("proving"))
		}
		// C's checkpoint unlike its header, past B's: B's reads agree, so the Outbox's own failure stands.
		const tail = [...messages.slice(0, 2), [[[...messages[2]![0]![0]!, Fr.random()]]]]
		state.posted = true
		state.foreignRoots = true
		node.getL2ToL1Messages.mockResolvedValueOnce(tail as never)
		await expect(status(c, inB)).rejects.toThrow(/^Local epoch out-hash does not match Outbox/)
		state.foreignRoots = false
		const request = reader.request.getMockImplementation()!
		reader.request.mockImplementation(async (q) => {
			if (q.method === "eth_call") throw new Error("outbox unreachable")
			return request(q)
		})
		node.getL2ToL1Messages.mockResolvedValueOnce(messages.slice(0, 2) as never)
		await expect(status(c, inC)).rejects.toThrow("outbox unreachable")
	})

	// Near the tip, a checkpoint can land between the epoch's two list reads, or each read can reach a replica
	// at another height: one list then holds a trailing checkpoint the other lacks.
	it("reads a ticket as proving while the epoch's message and checkpoint lists differ by a trailing checkpoint", async () => {
		const { c, node } = await world({ twin: true, split: true })
		const out = { kind: "public", token: TOKEN, payee: getAddress(OUT.payee), amount: BigInt(OUT.amount) } as const
		const [inB, inC]: ExitTicket[] = [
			{ ...out, l2TxHash: TX_B, messageIndexInTx: 0 },
			{ ...out, l2TxHash: TX_C, messageIndexInTx: 0 },
		]
		const messages = (await node.getL2ToL1Messages()) as unknown[]
		const checkpoints = (await node.getCheckpointsData({})) as unknown[]
		for (const [ticket, messageCount, checkpointCount] of [
			[inC, 3, 2],
			[inB, 3, 2],
			[inC, 2, 3],
		] as const) {
			node.getL2ToL1Messages.mockResolvedValueOnce(messages.slice(0, messageCount) as never)
			node.getCheckpointsData.mockResolvedValueOnce(checkpoints.slice(0, checkpointCount) as never)
			expect(await status(c, ticket)).toBe("proving")
		}
	})

	it("builds a covered ticket's witness while the epoch's lists differ by a checkpoint past the ones the Outbox covers", async () => {
		const { c, state, node } = await world({ twin: true, split: true })
		state.posted = true
		state.provenCheckpoints = 2
		const out = { kind: "public", token: TOKEN, payee: getAddress(OUT.payee), amount: BigInt(OUT.amount) } as const
		const inB: ExitTicket = { ...out, l2TxHash: TX_B, messageIndexInTx: 0 }
		const honest = await witnessOf(c, inB)
		expect(honest?.numCheckpointsInEpoch).toBe(2n)
		const messages = (await node.getL2ToL1Messages()) as unknown[]
		const checkpoints = (await node.getCheckpointsData({})) as unknown[]
		for (const [messageCount, checkpointCount] of [
			[3, 2],
			[2, 3],
		] as const) {
			node.getL2ToL1Messages.mockResolvedValueOnce(messages.slice(0, messageCount) as never)
			node.getCheckpointsData.mockResolvedValueOnce(checkpoints.slice(0, checkpointCount) as never)
			expect(await witnessOf(c, inB)).toEqual(honest)
		}
	})

	it("reads a ticket as proving while its transaction comes back without its effect", async () => {
		const { c, state, node } = await world()
		state.posted = true
		const [ragequit] = await exitTickets(c, {})
		node.getTxReceipt.mockImplementationOnce(async (h) => ({ status: TxStatus.PROPOSED, txHash: h }) as never)
		expect(await status(c, ragequit!)).toBe("proving")
		expect(await status(c, ragequit!)).toBe("ready")
	})

	it("names a block by its hex number, and retries a header that has a hash but no number yet", async () => {
		const { c, state, reader } = await world()
		state.posted = true
		const [ragequit] = await exitTickets(c, {})
		const w = await witnessOf(c, ragequit!)
		paidAt(state, ragequit!, w!)
		state.settled.push(settledFor(ragequit!, w!, toHex(0xf2n, { size: 32 }), 250n))
		expect(await decided(c, ragequit!)).toBe("settled")
		const named = reader.request.mock.calls.filter(([r]) => r.method === "eth_getBlockByNumber").map(([r]) => r.params[0])
		expect(named).toContain(numberToHex(250n))
		expect(named.every((n) => typeof n === "string")).toBe(true)
		reader.request.mockResolvedValueOnce({ number: null, hash: toHex(1n, { size: 32 }) } as never)
		expect((await exitReads(c).pin()).number).toBe(300n)
	})

	it("reads an ExitSettled without a payee as one that does not pay the ticket", async () => {
		const { c, state } = await world()
		state.posted = true
		const [ragequit] = await exitTickets(c, {})
		const w = await witnessOf(c, ragequit!)
		paidAt(state, ragequit!, w!)
		state.settled.push({ ...settledFor(ragequit!, w!, toHex(0xf2n, { size: 32 }), 250n), payee: undefined as never })
		await expect(decided(c, ragequit!)).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
	})

	it("reads headers without their transactions, and stops the ExitSettled scan at the first window holding it", async () => {
		const { c, state, reader } = await world()
		state.posted = true
		state.head = 25_000n
		const [ragequit] = await exitTickets(c, {})
		const w = await witnessOf(c, ragequit!)
		paidAt(state, ragequit!, w!)
		state.settled.push(settledFor(ragequit!, w!, toHex(0xf2n, { size: 32 }), 250n))
		expect(await decided(c, ragequit!)).toBe("settled")
		expect(reader.getLogs).toHaveBeenCalledOnce()
		const headers = reader.request.mock.calls.filter(([r]) => r.method === "eth_getBlockByNumber")
		expect(headers.length > 0 && headers.every(([r]) => r.params[1] === false)).toBe(true)
	})

	it("reads a paid ticket's settlement live, as without memory, once its kept windows answer no event", async () => {
		const { c, state, reader } = await world()
		const m = { ...c, windows: new FinalWindows() }
		state.posted = true
		state.head = 25_000n
		state.l1Final = 24_000n
		const [ragequit] = await exitTickets(c, {})
		const w = await witnessOf(c, ragequit!)
		paidAt(state, ragequit!, w!)
		state.settled.push(settledFor(ragequit!, w!, toHex(0xf2n, { size: 32 }), 24_500n))
		const logReads = async () => {
			reader.getLogs.mockClear()
			expect(await decided(m, ragequit!)).toBe("settled")
			return reader.getLogs.mock.calls.length
		}
		const full = await logReads()
		// A backend that has not indexed the event yet answers its window without it, once.
		const answer = reader.getLogs.getMockImplementation() as NonNullable<ReturnType<typeof reader.getLogs.getMockImplementation>>
		let short = 1
		reader.getLogs.mockImplementation(async (q) => (q.toBlock >= 24_500n && short-- > 0 ? [] : answer(q)))
		// The two windows above the kept ones, the second answered short, then the whole scan live.
		expect(await logReads()).toBe(2 + full)
		expect(await logReads()).toBe(full)
	})

	it("reads proving until an Outbox root covers the ticket, then ready, and settled only once the portal paid its own exit id", async () => {
		const { c, state } = await world()
		const [ragequit] = await exitTickets(c, {})
		expect(await status(c, ragequit!)).toBe("proving")
		state.posted = true
		expect(await status(c, ragequit!)).toBe("ready")
		const w = await witnessOf(c, ragequit!)
		// Another exit id paid at the ticket's own leaf leaves the ticket unpaid, with no free leaf of its message to take.
		const another = exitIdOf(ragequit!.l2TxHash, ragequit!.messageIndexInTx + 1)
		state.consumed.add(`${w!.epoch}:${w!.leafId}`)
		state.paid.add(another)
		state.settled.push({ ...settledFor(ragequit!, w!, toHex(0xf1n, { size: 32 }), 250n), exitId: another })
		expect(await status(c, ragequit!)).toBe("proving")
		paidAt(state, ragequit!, { ...w!, leafId: w!.leafId + 1n })
		expect(await status(c, ragequit!)).toBe("settled")
		// The settle path names the transaction, so it needs the event under the ticket's exit id.
		await expect(decided(c, ragequit!)).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
		state.settled.push(settledFor(ragequit!, { ...w!, leafId: w!.leafId + 1n }, toHex(0xf2n, { size: 32 }), 250n))
		expect(await decided(c, ragequit!)).toBe("settled")
	})

	it("reads two identical exits each by its own exit id when one is paid at the other's leaf", async () => {
		const { c, state } = await world()
		state.posted = true
		const [b0, b2] = (await exitTickets(c, {})).filter((t) => t.kind === "public" && BigInt(t.payee) === BigInt(OUT.payee))
		const w2 = (await witnessOf(c, b2!))!
		paidAt(state, b0!, w2)
		state.settled.push(settledFor(b0!, w2, toHex(0xf3n, { size: 32 }), 250n))
		expect([await status(c, b0!), await status(c, b2!)]).toEqual(["settled", "ready"])
		expect(await exitState(exitReads(c), b0!)).toEqual({ status: "settled", tx: toHex(0xf3n, { size: 32 }) })
		expect((await exitState(exitReads(c), b2!)).status).toBe("ready")
	})

	it("reads an exit as ready, with no event scan, while the pinned header's portal has not paid its exit id, even with an event for it", async () => {
		const { c, state, reader } = await world()
		state.posted = true
		const [ragequit] = await exitTickets(c, {})
		const w = await witnessOf(c, ragequit!)
		// An event for an exit id that the pinned header's own state has not paid comes from another branch.
		state.settled.push(settledFor(ragequit!, w!, toHex(0xf2n, { size: 32 }), 250n))
		expect(await status(c, ragequit!)).toBe("ready")
		expect(await decided(c, ragequit!)).toBe("ready")
		expect(reader.getLogs).not.toHaveBeenCalled()
	})

	it("reads the Outbox at one pinned header's hash, scans no further than it, and refuses the decision once that header moved", async () => {
		const { c, state, reader } = await world()
		state.posted = true
		const [ragequit] = await exitTickets(c, {})
		expect(await status(c, ragequit!)).toBe("ready")
		expect(state.latest).toEqual([300n])
		expect(state.calls.length).toBeGreaterThan(1)
		expect(state.calls).toEqual(state.calls.map(() => ({ blockHash: toHex(300n, { size: 32 }) })))
		const w = await witnessOf(c, ragequit!)
		paidAt(state, ragequit!, w!)
		state.settled.push(settledFor(ragequit!, w!, toHex(0xf2n, { size: 32 }), 250n))
		expect(await decided(c, ragequit!)).toBe("settled")
		expect(reader.getLogs.mock.calls.map(([q]) => q.toBlock)).toEqual([300n])
		state.reorgOnCall = true
		await expect(status(c, ragequit!)).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
		await expect(decided(c, ragequit!)).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
	})

	it.each([
		["another payee", { payee: SENDER }],
		["another amount", { amount: BigInt(RQ.amount) + 1n }],
		["another label", { label: 0n }],
		["another block hash than the canonical header's", { blockHash: toHex(1n, { size: 32 }) }],
		["no block hash", { blockHash: null }],
	])("refuses the ExitSettled under its exit id with %s", async (_, change) => {
		const { c, state } = await world()
		state.posted = true
		const [ragequit] = await exitTickets(c, {})
		const w = await witnessOf(c, ragequit!)
		paidAt(state, ragequit!, w!)
		state.settled.push({ ...settledFor(ragequit!, w!, toHex(0xf2n, { size: 32 }), 250n), ...change })
		await expect(decided(c, ragequit!)).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
	})

	it("refuses a ticket whose message index names another message, and one whose transaction the node dropped", async () => {
		const { c } = await world()
		const [, out] = await exitTickets(c, {})
		await expect(status(c, { ...out!, messageIndexInTx: 1 })).rejects.toMatchObject({ code: "TICKET_NOT_FOUND" })
		await expect(status(c, { ...out!, l2TxHash: toHex(0xccn, { size: 32 }) })).rejects.toMatchObject({ code: "TICKET_NOT_FOUND" })
	})

	it("reads a ready or a settled ticket's status with as many Ethereum requests a year after the deploy block as just after it", async () => {
		const YEAR = 100n + 2_640_000n
		const requests = async (head: bigint, settledIn?: bigint) => {
			const { c, state, reader } = await world()
			state.posted = true
			state.head = head
			const [t] = await exitTickets(c, {})
			if (settledIn !== undefined) {
				const w = await witnessOf(c, t!)
				paidAt(state, t!, w!)
				state.settled.push(settledFor(t!, w!, toHex(0xf2n, { size: 32 }), settledIn))
			}
			reader.request.mockClear()
			reader.getLogs.mockClear()
			const read = await status(c, t!)
			return { read, requests: reader.request.mock.calls.length + reader.getLogs.mock.calls.length }
		}
		const ready = await requests(300n)
		expect(ready.read).toBe("ready")
		expect(await requests(YEAR)).toEqual(ready)
		const settled = await requests(300n, 250n)
		expect(settled.read).toBe("settled")
		expect(await requests(YEAR, YEAR - 1n)).toEqual(settled)
	})
})

describe("settle", () => {
	it.each([
		["a ragequit", 0, "settleRagequit", (t: ExitTicket) => [t.payee, t.amount, t.kind === "ragequit" && t.label]],
		["a public exit", 3, "settlePublicExit", (t: ExitTicket) => [t.payee, t.amount]],
	] as const)(
		"settles %s with its witness and returns the transaction of its ExitSettled, read past the older head viem shares",
		async (_, i, fn, head) => {
			const { c, state, reader, l1, writeContract, cosigner } = await world()
			state.posted = true
			const t = (await exitTickets(c, {}))[i]!
			const w = await witnessOf(c, t)
			const pinned = { blockHash: w!.at.hash }
			const tx = await settle(c, t, l1)
			const exitId = exitIdOf(t.l2TxHash, t.messageIndexInTx)
			const cosign = { checkpointNumber: PROVEN, exitId, signature: SIG }
			const args = [...head(t), w!.epoch, w!.numCheckpointsInEpoch, w!.leafIndex, w!.path, cosign]
			expect(reader.simulateContract).toHaveBeenCalledWith(expect.objectContaining({ address: PORTAL, functionName: fn, args }))
			// Registry, rollup, its proven checkpoint and that checkpoint's root: all at the witness's header.
			expect(state.cosignCalls).toEqual([pinned, pinned, pinned, pinned])
			const messageHash = exitMessageHash(D, t).toString()
			expect(cosigner.signExit.mock.calls).toEqual([[{ teeRegistry: TEE, archiveRoot: ARCHIVE, messageHash, exitId }]])
			expect(writeContract).toHaveBeenCalledOnce()
			// A wallet client without a chain sends with null, which viem reads as no chain to assert.
			expect(writeContract).toHaveBeenCalledWith(expect.objectContaining({ chain: null }))
			expect(reader.waitForTransactionReceipt).toHaveBeenCalledWith(expect.objectContaining({ timeout: c.timing.receiptTimeoutMs }))
			expect(tx).toBe(state.settled[0]?.tx)
			expect(await status(c, t)).toBe("settled")
			expect(await settle(c, t, l1)).toBe(tx)
			expect(writeContract).toHaveBeenCalledOnce()
		},
	)

	it("settles under a policy co-signer asked at L1's finalized header, the archive its signer checks, while the send stays on the witness's, and asks no blind signature", async () => {
		const { c, state, reader, l1, writeContract, cosigner } = await world()
		state.posted = true
		state.l1Final = state.head - 2n
		const final = { number: state.l1Final, hash: toHex(state.l1Final, { size: 32 }) }
		const t = (await exitTickets(c, {}))[0]!
		const w = await witnessOf(c, t)
		const exitId = exitIdOf(t.l2TxHash, t.messageIndexInTx)
		const cosign = { checkpointNumber: PROVEN - 1n, exitId, signature: `0x${"ee".repeat(65)}` as Hex }
		const cosignTicket = vi.fn(async (_t: ExitTicket, _at: unknown) => cosign)
		await settle({ ...c, cosigner: { cosignTicket } }, t, l1)
		expect(cosignTicket.mock.calls).toEqual([[t, final]])
		expect(cosigner.signExit).not.toHaveBeenCalled()
		const proof = [w!.epoch, w!.numCheckpointsInEpoch, w!.leafIndex, w!.path, cosign]
		expect(reader.simulateContract).toHaveBeenCalledWith(expect.objectContaining({ args: expect.arrayContaining(proof) }))
		expect(writeContract).toHaveBeenCalledOnce()
	})

	it("reads a ticket ready for a policy co-signer only once a root covers it at L1's finalized header, and for a blind one at the latest", async () => {
		const { c, state, l1, writeContract } = await world()
		state.posted = true
		state.postedAt = state.head
		state.l1Final = state.head - 2n
		const t = (await exitTickets(c, {}))[0]!
		const cosignTicket = vi.fn(async (_t: ExitTicket, _at: unknown): Promise<Cosign> => {
			throw new Error("not ready, so never asked")
		})
		const policy = { ...c, cosigner: { cosignTicket } }
		expect(await status(c, t)).toBe("ready")
		expect([await status(policy, t), await decided(policy, t)]).toEqual(["proving", "proving"])
		await expect(settle(policy, t, l1)).rejects.toMatchObject({ code: "EXIT_NOT_READY" })
		expect(cosignTicket).not.toHaveBeenCalled()
		expect(writeContract).not.toHaveBeenCalled()
		state.l1Final = state.head
		expect([await status(policy, t), await decided(policy, t)]).toEqual(["ready", "ready"])
	})

	it("makes a ticket wait for a root at L1's finalized header under a co-signer factory's result, then asks it there", async () => {
		const { c, state, l1, writeContract } = await world()
		state.posted = true
		state.postedAt = state.head
		state.l1Final = state.head - 2n
		const t = (await exitTickets(c, {}))[0]!
		const exitId = exitIdOf(t.l2TxHash, t.messageIndexInTx)
		const cosignTicket = vi.fn(async (_t: ExitTicket, _at: unknown) => ({ checkpointNumber: PROVEN, exitId, signature: SIG }))
		const made = exitCosignerOf(
			() => ({ cosignTicket }),
			async () => ({ deployment: c.deployment, reader: c.reader, node: c.node as never }),
		)
		const policy = { ...c, cosigner: await made() }
		expect(await status(c, t)).toBe("ready")
		expect([await status(policy, t), await decided(policy, t)]).toEqual(["proving", "proving"])
		await expect(settle(policy, t, l1)).rejects.toMatchObject({ code: "EXIT_NOT_READY" })
		expect(cosignTicket).not.toHaveBeenCalled()
		state.l1Final = state.head
		await settle(policy, t, l1)
		expect(cosignTicket.mock.calls).toEqual([[t, { number: state.l1Final, hash: toHex(state.l1Final, { size: 32 }) }]])
		expect(writeContract).toHaveBeenCalledOnce()
	})

	it("asks a policy co-signer at the finalized header its readiness was read at, though a lagging replica then answers an older one, and retries one not served", async () => {
		const { c, state, l1, writeContract } = await world()
		state.posted = true
		const t = (await exitTickets(c, {}))[0]!
		const exitId = exitIdOf(t.l2TxHash, t.messageIndexInTx)
		const cosignTicket = vi.fn(async (_t: ExitTicket, _at: unknown) => ({ checkpointNumber: PROVEN, exitId, signature: SIG }))
		const ready = state.head - 2n
		state.finalReads = [null, ready, ready - 1n]
		await settle({ ...c, cosigner: { cosignTicket } }, t, l1)
		expect(cosignTicket.mock.calls).toEqual([[t, { number: ready, hash: toHex(ready, { size: 32 }) }]])
		expect(writeContract).toHaveBeenCalledOnce()
	})

	it("co-signs and settles each ticket of one transaction under the exit id of its own message index, identical exits included", async () => {
		const { c, state, l1, writeContract, cosigner } = await world()
		state.posted = true
		const inB = (await exitTickets(c, {})).filter((t) => t.l2TxHash === TX_B)
		expect(inB.map((t) => t.messageIndexInTx)).toEqual([0, 1, 2])
		for (const t of inB) await settle(c, t, l1)
		const ids = [0, 1, 2].map((i) => exitIdOf(TX_B, i))
		expect(new Set(ids).size).toBe(3)
		expect(cosigner.signExit.mock.calls.map(([x]) => (x as CosignExitV2).exitId)).toEqual(ids)
		expect(writeContract.mock.calls.map(([call]) => (call.args.at(-1) as Cosign).exitId)).toEqual(ids)
	})

	it("fails closed without a cosigner, before any send, yet still finds a settle someone else sent", async () => {
		const { c, state, reader, l1, writeContract } = await world()
		state.posted = true
		const t = (await exitTickets(c, {}))[0]!
		const unsigned = { ...c, cosigner: undefined }
		await expect(settle(unsigned, t, l1)).rejects.toMatchObject({ code: "COSIGNER_MISSING" })
		await expect(settleBatch(batching(unsigned), [t], l1)).rejects.toMatchObject({ code: "COSIGNER_MISSING" })
		expect(state.cosignCalls).toEqual([])
		expect(reader.simulateContract).not.toHaveBeenCalled()
		expect(writeContract).not.toHaveBeenCalled()
		const tx = await settle(c, t, l1)
		expect(await settle(unsigned, t, l1)).toBe(tx)
	})

	// A broadcast settle's only re-read is the floored one: no unfloored read follows its UNCERTAIN.
	it.each([
		[2, "returns its own transaction once the backend catches up"],
		[4, "keeps the hash as UNCERTAIN when the backend still lags after three retries, with no read after"],
	])("checks its settle at a header no lower than the receipt's block: lagging %i reads, it %s", async (lagging) => {
		const { c, state, l1, writeContract } = await world()
		state.posted = true
		const [t] = await exitTickets(c, {})
		const send = writeContract.getMockImplementation()!
		writeContract.mockImplementationOnce(async (call) => {
			const tx = await send(call)
			state.lags = Array.from({ length: lagging }, () => 1n)
			state.latest = []
			return tx
		})
		const result = await settle(c, t!, l1).catch((e: unknown) => e)
		const { tx, block } = state.settled[0]!
		const behind = Array.from({ length: lagging }, () => block - 1n)
		if (lagging < 4) {
			expect(result).toBe(tx)
			expect(state.latest).toEqual([...behind, block])
		} else {
			expect(result).toMatchObject({ code: "UNCERTAIN", l1TxHash: tx })
			expect(state.latest).toEqual(behind)
		}
	})

	it("keeps a broadcast settle's hash as UNCERTAIN when the event lookup after it fails", async () => {
		const { c, state, reader, l1, writeContract } = await world()
		state.posted = true
		const [t] = await exitTickets(c, {})
		const send = writeContract.getMockImplementation()!
		writeContract.mockImplementationOnce(async (call) => {
			const tx = await send(call)
			reader.getLogs.mockRejectedValue(new Error("connection refused"))
			return tx
		})
		const e = await settle(c, t!, l1).catch((x: unknown) => x)
		expect(e).toMatchObject({ code: "UNCERTAIN", l1TxHash: state.settled[0]?.tx })
	})

	it("reports the user's refusal of the settle as a refusal, also from a wallet client that throws at the call", async () => {
		const { c, state, l1, writeContract } = await world()
		state.posted = true
		const [t] = await exitTickets(c, {})
		const refused = { code: "RPC_FAILED", source: "UserRejectedRequestError" }
		writeContract.mockRejectedValueOnce(new UserRejectedRequestError(new Error("no")))
		await expect(settle(c, t!, l1)).rejects.toMatchObject(refused)
		writeContract.mockImplementationOnce((() => {
			throw new UserRejectedRequestError(new Error("no"))
		}) as never)
		await expect(settle(c, t!, l1)).rejects.toMatchObject(refused)
	})

	it("reads any other failure of the wallet's send as UNCERTAIN naming the class it failed with, and a failed simulate as what it is", async () => {
		const { c, state, reader, l1, writeContract } = await world()
		state.posted = true
		const [t] = await exitTickets(c, {})
		const named = (name: string, message: string, cause?: Error) => Object.assign(new Error(message, { cause }), { name })
		const nonce = named("NonceTooLowError", "0xabc nonce 7 is below 9", new Error("raw node text"))
		writeContract.mockRejectedValueOnce(named("ContractFunctionExecutionError", "settle(0x…) failed", nonce))
		const e = await settle(c, t!, l1).catch((x: unknown) => x)
		expect(e).toBeInstanceOf(BridgeClientError)
		expect(e).toMatchObject({ code: "UNCERTAIN", source: "NonceTooLowError", l1TxHash: undefined })
		expect(String((e as Error).message)).not.toMatch(/nonce|0x/)
		class RelayTimeout extends Error {}
		writeContract.mockRejectedValueOnce(named("ContractFunctionExecutionError", "settle failed", new RelayTimeout("late")))
		await expect(settle(c, t!, l1)).rejects.toMatchObject({ code: "UNCERTAIN", source: "RelayTimeout" })
		reader.simulateContract.mockRejectedValueOnce(new Error("socket hang up"))
		await expect(settle(c, t!, l1)).rejects.not.toMatchObject({ code: "UNCERTAIN" })
	})

	it("keeps the hash as UNCERTAIN when the wallet replaced the send with a transaction that mined without settling", async () => {
		const { c, state, reader, l1, writeContract } = await world()
		state.posted = true
		const [t] = await exitTickets(c, {})
		const ours = toHex(0xd0n, { size: 32 })
		writeContract.mockImplementationOnce(async () => ours)
		reader.waitForTransactionReceipt.mockImplementationOnce(async () => {
			state.head += 1n
			return { status: "success", transactionHash: toHex(0xd1n, { size: 32 }), blockNumber: state.head }
		})
		await expect(settle(c, t!, l1)).rejects.toMatchObject({ code: "UNCERTAIN", l1TxHash: ours })
	})

	it.each([
		["a null header, retried by the pin alone", [{ result: null }], 4],
		["provider errors mixed with null headers", [...Array.from({ length: 3 }, () => ({ error: NOT_FOUND })), { result: null }], 1],
		["a null header after provider errors", [{ result: null }, { error: NOT_FOUND }], 2],
	])("pins through the client's own reader within one four-read budget: %s", async (_, answers, requests) => {
		let n = 0
		const { url, methods } = await endpoint(() => answers[n++ % answers.length]!)
		const timing = { receiptTimeoutMs: 1_000, pollingIntervalMs: 1 }
		const c = { deployment: D, reader: l1Reader(url, timing), node: {}, timing } as unknown as ExitContext
		await expect(exitReads(c).pin()).rejects.toBeDefined()
		expect(methods).toEqual(Array.from({ length: requests }, () => "eth_getBlockByNumber"))
	})

	it("refuses a wallet on another chain, and a ticket no root covers yet, before any send", async () => {
		const { c, l1, writeContract } = await world()
		const [ragequit] = await exitTickets(c, {})
		await expect(settle(c, ragequit!, l1)).rejects.toMatchObject({ code: "EXIT_NOT_READY" })
		;(l1 as { getChainId: () => Promise<number> }).getChainId = async () => 1
		await expect(settle(c, ragequit!, l1)).rejects.toMatchObject({ code: "CHAIN_MISMATCH" })
		expect(writeContract).not.toHaveBeenCalled()
	})

	it("refuses a wallet without an account, and one whose own chain is another, then settles from one on the deployment's chain", async () => {
		const { c, state, l1, writeContract } = await world()
		state.posted = true
		const [ragequit] = await exitTickets(c, {})
		const wallet = l1 as unknown as Record<string, unknown>
		await expect(settle(c, ragequit!, { ...wallet, account: undefined } as never)).rejects.toMatchObject({
			code: "RPC_FAILED",
			source: "AccountNotFoundError",
		})
		await expect(settle(c, ragequit!, { ...wallet, chain: { id: 1 } } as never)).rejects.toMatchObject({ code: "CHAIN_MISMATCH" })
		expect(writeContract).not.toHaveBeenCalled()
		const chain = { id: D.chainId }
		expect(await settle(c, ragequit!, { ...wallet, chain } as never)).toBe(state.settled[0]?.tx)
		expect(writeContract).toHaveBeenCalledWith(expect.objectContaining({ chain }))
	})

	it("reads a wallet's answer that is no hash, or a receipt that names none, as a send that may be out, never as one that went nowhere", async () => {
		const { c, state, reader, l1, writeContract } = await world()
		state.posted = true
		const [t] = await exitTickets(c, {})
		writeContract.mockImplementationOnce(async () => "0x12")
		const err = await settle(c, t!, l1).catch((e: unknown) => e)
		expect(err).toMatchObject({ code: "UNCERTAIN", l1TxHash: undefined })
		// A receipt that names no transaction is no receipt: the send keeps its hash and may still land.
		const ours = toHex(0xd1n, { size: 32 })
		writeContract.mockImplementationOnce(async () => ours)
		reader.waitForTransactionReceipt.mockImplementationOnce(async () => ({ status: "success", blockNumber: state.head }) as never)
		await expect(settle(c, t!, l1)).rejects.toMatchObject({ code: "UNCERTAIN", l1TxHash: ours })
	})

	it.each([
		["success", "MINED_UNREAD"],
		["reverted", "REVERTED"],
	])("reads its own receipt with status %s and no ExitSettled as %s, keeping the hash", async (receiptStatus, code) => {
		const { c, state, reader, l1, writeContract } = await world()
		state.posted = true
		const [t] = await exitTickets(c, {})
		const ours = toHex(0xd0n, { size: 32 })
		writeContract.mockImplementationOnce(async () => ours)
		reader.waitForTransactionReceipt.mockImplementationOnce(async () => {
			state.head += 1n
			return { status: receiptStatus, transactionHash: ours, blockNumber: state.head }
		})
		await expect(settle(c, t!, l1)).rejects.toMatchObject({ code, l1TxHash: ours })
	})
})

type Call3 = { target: Address; allowFailure: boolean; callData: Hex }
type Batch = { functionName: string; args: readonly unknown[] }

/**
 * `world`'s chain running `aggregate3` as Multicall3 does with every call allowed to fail: one
 * transaction, each settle on its own. `refuse` fails those calls of the next simulation; `skip` drops
 * those calls of the next batch sent, as an inner call that ran out of gas.
 */
function withMulticall(w: Awaited<ReturnType<typeof world>>, o: { refuse?: number[]; skip?: number[] } = {}) {
	const { state, reader, writeContract } = w
	const single = writeContract.getMockImplementation()!
	const leaf = (data: Hex) => {
		const { functionName, args } = decodeFunctionData({ abi: PROCESSOR_PORTAL_ABI, data })
		const path = args.at(-2) as Hex[]
		const [payee, amount, label] = args as unknown as [Address, bigint, bigint]
		const epoch = args.at(-5) as bigint
		const leafId = 2n ** BigInt(path.length) + (args.at(-3) as bigint)
		const { exitId } = args.at(-1) as Cosign
		return { exitId, epoch, leafId, payee, amount, label: functionName === "settleRagequit" ? label : 0n }
	}
	// The portal pays a leaf once and an exit id once.
	const paid = (l: { exitId: Hex; epoch: bigint; leafId: bigint }) =>
		state.consumed.has(`${l.epoch}:${l.leafId}`) || state.paid.has(l.exitId)
	const calls = (call: Batch) => call.args[0] as Call3[]
	reader.simulateContract.mockImplementation((async (call: Batch) => {
		if (call.functionName !== "aggregate3") return {}
		const refused = new Set(o.refuse ?? [])
		o.refuse = []
		// Multicall3 runs the calls in order: one that lands takes its leaf and exit id from the ones after it.
		const landed = new Set<string>()
		const lands = (n: number, l: ReturnType<typeof leaf>) => {
			const keys = [`${l.epoch}:${l.leafId}`, l.exitId]
			if (refused.has(n) || paid(l) || keys.some((k) => landed.has(k))) return false
			for (const k of keys) landed.add(k)
			return true
		}
		return { result: calls(call).map((x, n) => ({ success: lands(n, leaf(x.callData)), returnData: "0x" })) }
	}) as never)
	writeContract.mockImplementation(async (call) => {
		if (call.functionName !== "aggregate3") return single(call)
		const skipped = new Set(o.skip ?? [])
		o.skip = []
		const tx = toHex(0xb0n + BigInt(state.head), { size: 32 })
		state.head += 1n
		for (const [n, x] of calls(call).entries()) {
			const l = leaf(x.callData)
			if (skipped.has(n) || paid(l)) continue
			state.consumed.add(`${l.epoch}:${l.leafId}`)
			state.paid.add(l.exitId)
			state.settled.push({ ...l, tx, block: state.head })
		}
		return tx
	})
	// A batch that paid nothing still mined, in the head block as the canonical branch has it now.
	reader.waitForTransactionReceipt.mockImplementation(async ({ hash }: { hash: Hash }) => receiptAt(state, hash))
}

const receiptAt = (state: Awaited<ReturnType<typeof world>>["state"], hash: Hash) => ({
	status: "success",
	transactionHash: hash,
	blockNumber: state.head,
	blockHash: toHex(state.head + (state.fork << 64n), { size: 32 }),
})

describe("settleBatch", () => {
	/** The three identical public exits to one payee: B's two and C's twin. */
	async function setup(o: Parameters<typeof withMulticall>[1] = {}) {
		const w = await world({ twin: true })
		withMulticall(w, o)
		w.state.posted = true
		const c = batching(w.c)
		const listed = (await exitTickets(c, {})).filter((t) => t.kind === "public" && BigInt(t.payee) === BigInt(OUT.payee))
		expect(listed).toHaveLength(2)
		// C's twin has a message but no ticket event, so it is built as its listing would read.
		const tickets = [...listed, { ...listed[0]!, l2TxHash: TX_C, messageIndexInTx: 0 }]
		return { ...w, c, tickets }
	}

	it("sends one aggregate3 of each ticket's settle to the portal, each allowed to fail, with no value and a gas limit of its own, and reads each outcome from the portal", async () => {
		const { c, l1, writeContract, tickets } = await setup()
		const paths = await Promise.all(tickets.map(async (t) => (await witnessOf(c, t))!.path))
		const outcomes = await settleBatch(c, tickets, l1)
		expect(writeContract).toHaveBeenCalledOnce()
		const call = writeContract.mock.calls[0]![0] as Batch & Record<string, unknown>
		// An estimate would let an inner settle run out of gas while the batch succeeds.
		expect(call).toMatchObject({ address: MULTICALL3, functionName: "aggregate3", value: 0n, gas: settleBatchGas(paths) })
		expect((call.args[0] as Call3[]).map((x) => [x.target, x.allowFailure])).toEqual(tickets.map(() => [PORTAL, true]))
		const [first] = outcomes
		expect(first?.kind).toBe("collected")
		expect(outcomes).toEqual(tickets.map(() => first))
		for (const t of tickets) expect(await status(c, t)).toBe("settled")
	})

	it("asks a policy co-signer for each ticket at L1's finalized header", async () => {
		const { c, state, l1, tickets } = await setup()
		state.l1Final = state.head - 1n
		const final = { number: state.l1Final, hash: toHex(state.l1Final, { size: 32 }) }
		const cosignTicket = vi.fn(
			async (t: ExitTicket, _at: unknown): Promise<Cosign> => ({
				checkpointNumber: PROVEN,
				exitId: exitIdOf(t.l2TxHash, t.messageIndexInTx),
				signature: SIG,
			}),
		)
		const outcomes = await settleBatch({ ...c, cosigner: { cosignTicket } }, tickets, l1)
		expect(outcomes.map((o) => o.kind)).toEqual(tickets.map(() => "collected"))
		expect(cosignTicket.mock.calls).toEqual(tickets.map((t) => [t, final]))
	})

	// Fails if one ticket's own failure, which anyone can cause with a small exit to the payee, holds back the rest.
	it("leaves out a ticket the policy or its own settle request refuses, and sends the rest", async () => {
		const { c, state, l1, writeContract, tickets } = await setup()
		state.l1Final = state.head - 1n
		const [first, second, third] = tickets as [ExitTicket, ExitTicket, ExitTicket]
		const cosignTicket = vi.fn(async (t: ExitTicket, _at: unknown): Promise<Cosign> => {
			if (t === second) throw new PolicySignerRefused("S2_EXPIRED")
			if (t === third) throw new SettleRequestError("S1_MISSING")
			return { checkpointNumber: PROVEN, exitId: exitIdOf(t.l2TxHash, t.messageIndexInTx), signature: SIG }
		})
		const outcomes = await settleBatch({ ...c, cosigner: { cosignTicket } }, [first, second, third], l1)
		expect(outcomes.map((o) => o.kind)).toEqual(["collected", "refused", "refused"])
		expect(writeContract).toHaveBeenCalledOnce()
		expect((writeContract.mock.calls[0]![0] as Batch).args[0] as Call3[]).toHaveLength(1)
		expect(cosignTicket.mock.calls.map(([t]) => t)).toEqual([first, second, third])
		for (const t of [second, third]) expect(await status(c, t)).toBe("ready")
	})

	// Fails if a batch whose every ticket is refused still asks the wallet, or if a failure that is not one ticket's own
	// (the signer, the node) lets the batch go out without the tickets it hit.
	it("sends nothing when every ticket is refused or still proving, or when a failure is not one ticket's own", async () => {
		const { c, state, l1, writeContract, tickets } = await setup()
		state.l1Final = state.head - 1n
		const failing =
			(err: unknown) =>
			async (t: ExitTicket, _at: unknown): Promise<Cosign> =>
				t === tickets[1] ? Promise.reject(err) : Promise.reject(new PolicySignerRefused("S2_NULLIFIERS"))
		const plans: unknown[] = []
		const refused = await settleBatch(
			{ ...c, cosigner: { cosignTicket: failing(new SettleRequestError("SIGNER_UNREGISTERED")) } },
			tickets,
			l1,
			(p) => plans.push(p),
		)
		expect(refused).toEqual(tickets.map(() => ({ kind: "refused" })))
		for (const err of [new SignerUnreachable(), new PolicySignerRefused("BUSY"), new SettleRequestError("NODE_INCONSISTENT")]) {
			const cosignTicket = vi.fn(
				async (t: ExitTicket, _at: unknown): Promise<Cosign> =>
					t === tickets[1]
						? Promise.reject(err)
						: { checkpointNumber: PROVEN, exitId: exitIdOf(t.l2TxHash, t.messageIndexInTx), signature: SIG },
			)
			await expect(settleBatch({ ...c, cosigner: { cosignTicket } }, tickets, l1), String(err)).rejects.toBe(err)
		}
		// No root covers the tickets at L1's finalized header yet: each is still proving, which is its own state.
		state.postedAt = state.head
		state.l1Final = state.head - 2n
		const unasked = vi.fn(async (_t: ExitTicket, _at: unknown): Promise<Cosign> => Promise.reject(new Error("never asked")))
		expect(await settleBatch({ ...c, cosigner: { cosignTicket: unasked } }, tickets, l1, (p) => plans.push(p))).toEqual(
			tickets.map(() => ({ kind: "refused" })),
		)
		expect(unasked).not.toHaveBeenCalled()
		expect(plans).toEqual([])
		expect(writeContract).not.toHaveBeenCalled()
	})

	it("keeps one another payer settled first as already, leaves out one its simulation refuses, and reads one the mined batch did not pay as failed though the batch succeeded", async () => {
		const { c, state, l1, writeContract, tickets, cosigner } = await setup({ refuse: [0], skip: [0] })
		const [paid, refused, unpaid] = tickets as [ExitTicket, ExitTicket, ExitTicket]
		const w = (await witnessOf(c, paid))!
		const other = toHex(0xf2n, { size: 32 })
		paidAt(state, paid, w)
		state.settled.push(settledFor(paid, w, other, 250n))
		const outcomes = await settleBatch(c, tickets, l1)
		const signed = cosigner.signExit.mock.calls.map(([x]) => (x as CosignExitV2).exitId)
		expect(signed).toEqual([refused, unpaid].map((t) => exitIdOf(t.l2TxHash, t.messageIndexInTx)))
		const sent = writeContract.mock.calls[0]![0] as Batch
		expect(sent.args[0] as Call3[]).toHaveLength(1)
		expect(outcomes).toEqual([
			{ kind: "already", tx: other },
			{ kind: "refused" },
			{ kind: "failed", tx: toHex(0xb0n + 300n, { size: 32 }) },
		])
		expect(await status(c, refused)).toBe("ready")
		expect(await status(c, unpaid)).toBe("ready")
	})

	it("refuses two payees, a repeated ticket or more than MAX_SETTLES before anything is read, and a deployment without Multicall3's pinned code", async () => {
		const { c, l1, reader, writeContract, tickets } = await setup()
		const [t] = tickets as [ExitTicket]
		const elsewhere = { ...t, payee: getAddress(OUT_ELSEWHERE.payee), messageIndexInTx: 1 }
		const many = Array.from({ length: MAX_SETTLES + 1 }, (_, i) => ({ ...t, messageIndexInTx: i }))
		for (const bad of [[t, elsewhere], [t, t], many]) await expect(settleBatch(c, bad, l1)).rejects.toBeInstanceOf(RangeError)
		expect(reader.request).not.toHaveBeenCalled()
		const unpinned = { ...c, deployment: { ...c.deployment, maxBatch: 1 } }
		await expect(settleBatch(unpinned, tickets, l1)).rejects.toMatchObject({ code: "STAGE_UNSUPPORTED" })
		expect(writeContract).not.toHaveBeenCalled()
	})

	it("reports the user's refusal as a refusal", async () => {
		const { c, l1, writeContract, tickets } = await setup()
		writeContract.mockRejectedValueOnce(new UserRejectedRequestError(new Error("no")))
		await expect(settleBatch(c, tickets, l1)).rejects.toMatchObject({ code: "RPC_FAILED", source: "UserRejectedRequestError" })
	})

	it("hears the plan before the wallet is asked, and simulates the batch that shrank at its own limit before sending it", async () => {
		const { c, l1, reader, writeContract, tickets } = await setup({ refuse: [1] })
		const [a, left, b] = await Promise.all(tickets.map(async (t) => (await witnessOf(c, t))!.path))
		const paths = [a!, b!]
		const onPlan = vi.fn()
		await settleBatch(c, tickets, l1, onPlan)
		expect(onPlan.mock.calls).toEqual([[[{ kind: "sending" }, { kind: "refused" }, { kind: "sending" }]]])
		expect(onPlan.mock.invocationCallOrder[0]).toBeLessThan(writeContract.mock.invocationCallOrder[0]!)
		const simulated = reader.simulateContract.mock.calls.map(([x]) => x as Batch & { gas: bigint })
		expect(simulated.map((x) => [(x.args[0] as Call3[]).length, x.gas])).toEqual([
			[3, settleBatchGas([a!, left!, b!])],
			[2, settleBatchGas(paths)],
		])
		expect(writeContract.mock.calls[0]![0]).toMatchObject({ gas: settleBatchGas(paths) })
	})

	it("reads each sent ticket's outcome at the receipt's own block, though the head has moved on", async () => {
		const { c, l1, state, reader, tickets } = await setup({ skip: [1] })
		let from = 0
		let at: Hash | undefined
		reader.waitForTransactionReceipt.mockImplementationOnce(async ({ hash }: { hash: Hash }) => {
			const r = receiptAt(state, hash)
			from = state.calls.length
			at = r.blockHash
			state.head += 2n
			return r
		})
		const outcomes = await settleBatch(c, tickets, l1)
		expect(outcomes.map((o) => o.kind)).toEqual(["collected", "failed", "collected"])
		const after = state.calls.slice(from)
		expect(after.length).toBeGreaterThan(0)
		expect(after).toEqual(after.map(() => ({ blockHash: at })))
	})

	type World = Awaited<ReturnType<typeof setup>>
	it.each([
		["no receipt in time", (w: World) => w.reader.waitForTransactionReceipt.mockRejectedValueOnce(new Error("timed out")), "uncertain"],
		[
			"a receipt whose block then left the chain",
			(w: World) =>
				w.reader.waitForTransactionReceipt.mockImplementationOnce(async ({ hash }: { hash: Hash }) => {
					const r = receiptAt(w.state, hash)
					w.state.fork += 1n
					return r
				}),
			"uncertain",
		],
		[
			"a read after the receipt that fails",
			(w: World) =>
				w.reader.waitForTransactionReceipt.mockImplementationOnce(async ({ hash }: { hash: Hash }) => {
					w.reader.getLogs.mockRejectedValueOnce(new Error("down"))
					return receiptAt(w.state, hash)
				}),
			"uncertain",
		],
		[
			"a receipt that names no transaction",
			(w: World) =>
				w.reader.waitForTransactionReceipt.mockImplementationOnce(
					async ({ hash }: { hash: Hash }) => ({ ...receiptAt(w.state, hash), transactionHash: undefined }) as never,
				),
			"uncertain",
		],
		[
			"the receipt of a replacement",
			(w: World) =>
				w.reader.waitForTransactionReceipt.mockImplementationOnce(async () => receiptAt(w.state, toHex(0xfen, { size: 32 }))),
			"collected",
		],
		[
			"a consumed leaf whose event the reads do not find",
			async (w: World) => {
				const x = (await witnessOf(w.c, w.tickets[1]!))!
				w.reader.waitForTransactionReceipt.mockImplementationOnce(async ({ hash }: { hash: Hash }) => {
					paidAt(w.state, w.tickets[1]!, x)
					return receiptAt(w.state, hash)
				})
			},
			"collected",
		],
	] as const)("after %s, keeps what was known before the send and never reads a sent ticket as unpaid", async (_, arrange, paid) => {
		const w = await setup({ refuse: [0], skip: [0] })
		await arrange(w)
		const outcomes = await settleBatch(w.c, w.tickets, w.l1)
		const tx = (await w.writeContract.mock.results[0]!.value) as Hash
		expect(outcomes).toEqual([{ kind: "refused" }, { kind: "uncertain", tx }, { kind: paid, tx }])
	})
})

describe("a ticket an identical exit displaced", () => {
	const identical = async (c: ExitContext) =>
		(await exitTickets(c, {})).filter((t) => t.kind === "public" && BigInt(t.payee) === BigInt(OUT.payee))
	const leafOf = (call: { args: readonly unknown[] }) => 2n ** BigInt((call.args.at(-2) as Hex[]).length) + (call.args.at(-3) as bigint)

	it("settles at the leaf the identical exit left free once that exit's settle consumed its own", async () => {
		const { c, state, l1, writeContract } = await world()
		state.posted = true
		const [b0, b2] = await identical(c)
		const [w0, w2] = [(await witnessOf(c, b0!))!, (await witnessOf(c, b2!))!]
		paidAt(state, b0!, w2)
		state.settled.push(settledFor(b0!, w2, toHex(0xf3n, { size: 32 }), 250n))
		expect(await exitState(exitReads(c), b2!)).toMatchObject({ status: "ready", witness: { leafId: w0.leafId } })
		await settle(c, b2!, l1)
		expect(leafOf(writeContract.mock.calls[0]![0])).toBe(w0.leafId)
		expect([await status(c, b0!), await status(c, b2!)]).toEqual(["settled", "settled"])
	})

	it("settles at the free leaf when another member's transaction drops between the group's listing and its proof", async () => {
		const { c, state, l1, writeContract, node } = await world({ quartet: true })
		state.posted = true
		const [b0, b2] = await identical(c)
		const [w0, w2] = [(await witnessOf(c, b0!))!, (await witnessOf(c, b2!))!]
		paidAt(state, b0!, w2)
		state.settled.push(settledFor(b0!, w2, toHex(0xf3n, { size: 32 }), 250n))
		// TX_C's later reads, after the group's listing read it: one that names another transaction is an inconsistent
		// node, and fails the read; a dropped one leaves TX_C's members out.
		const read = node.getTxReceipt.getMockImplementation()!
		let reads = 0
		let late: "another" | "dropped" = "another"
		node.getTxReceipt.mockImplementation(async (h, o) => {
			if (h.toString() !== TX_C || reads++ === 0) return read(h, o)
			return (
				late === "dropped" ? { status: TxStatus.DROPPED, txHash: h } : { ...(await read(h, o)), txHash: TxHash.fromString(TX_A) }
			) as never
		})
		await expect(settle(c, b2!, l1)).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
		;[reads, late] = [0, "dropped"]
		await settle(c, b2!, l1)
		expect(leafOf(writeContract.mock.calls[0]![0])).toBe(w0.leafId)
	})

	it("gives the k-th displaced ticket of a batch the k-th free leaf, and sends one settle at a leaf two reads named", async () => {
		const setup = async () => {
			const w = await world({ quartet: true })
			withMulticall(w)
			w.state.posted = true
			const c = batching(w.c)
			const [b0, b2, c0, c1] = (await identical(c)) as [ExitTicket, ExitTicket, ExitTicket, ExitTicket]
			const wit = await Promise.all([b0, b2, c0, c1].map(async (t) => (await witnessOf(c, t))!))
			paidAt(w.state, b0, wit[2]!)
			paidAt(w.state, b2, wit[3]!)
			w.state.settled.push(settledFor(b0, wit[2]!, toHex(0xf3n, { size: 32 }), 250n))
			w.state.settled.push(settledFor(b2, wit[3]!, toHex(0xf4n, { size: 32 }), 250n))
			return { ...w, c, tickets: [b0, b2, c0, c1] as const, wit }
		}
		const fresh = await setup()
		const [, , c0, c1] = fresh.tickets
		const outcomes = await settleBatch(fresh.c, [c0, c1], fresh.l1)
		expect(outcomes.map((o) => o.kind)).toEqual(["collected", "collected"])
		const sent = (fresh.writeContract.mock.calls[0]![0] as Batch).args[0] as Call3[]
		const leaves = sent.map((x) => leafOf(decodeFunctionData({ abi: PROCESSOR_PORTAL_ABI, data: x.callData })))
		expect(leaves).toEqual([fresh.wit[0]!.leafId, fresh.wit[1]!.leafId])

		// Another payer's settle of c0 at b2's free leaf lands in the block c1's read pins, so that read gives c1 b0's
		// leaf, which c0's earlier read named too: the simulation drops c0, paid by then, and c1 settles there.
		const raced = await setup()
		const outsider = toHex(0xf5n, { size: 32 })
		const answer = raced.reader.request.getMockImplementation()!
		const secondPin = raced.state.latest.length + 1
		raced.reader.request.mockImplementation(async (q) => {
			if (q.method === "eth_getBlockByNumber" && q.params?.[0] === "latest" && raced.state.latest.length === secondPin) {
				raced.state.head += 1n
				paidAt(raced.state, c0, raced.wit[1]!)
				raced.state.settled.push(settledFor(c0, raced.wit[1]!, outsider, raced.state.head))
			}
			return answer(q)
		})
		const [first, second] = await settleBatch(raced.c, [c0, c1], raced.l1)
		expect([first, second?.kind]).toEqual([{ kind: "already", tx: outsider }, "collected"])
		const once = (raced.writeContract.mock.calls[0]![0] as Batch).args[0] as Call3[]
		expect(once.map((x) => leafOf(decodeFunctionData({ abi: PROCESSOR_PORTAL_ABI, data: x.callData })))).toEqual([raced.wit[0]!.leafId])
	})
})

describe("walletSend", () => {
	const chain = defineChain({
		id: 31337,
		name: "local",
		nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
		rpcUrls: { default: { http: ["http://127.0.0.1:8545"] } },
	})
	const ABI = [{ type: "function", name: "f", inputs: [], outputs: [], stateMutability: "nonpayable" }] as const
	const rpc = (code: number, message = "failed") => Object.assign(new Error(message), { code })

	/**
	 * viem's own contract write from a wallet on `chainId` that fails `eth_sendTransaction` with `failure`,
	 * and answers viem's `wallet_sendTransaction` fallback as a missing method, as the web's guard does.
	 */
	async function sendFailing(failure: unknown, chainId = 31337) {
		const sends: string[] = []
		const w = createWalletClient({
			account: SENDER,
			chain,
			transport: custom({
				async request({ method }) {
					if (method === "eth_chainId") return numberToHex(chainId)
					sends.push(method)
					throw method === "eth_sendTransaction" ? failure : rpc(-32601)
				},
			}),
		})
		const e = await walletSend(() => w.writeContract({ address: PORTAL, abi: ABI, functionName: "f", chain })).catch((x: unknown) => x)
		return { e, sends }
	}

	it.each([
		["a node's insufficient funds (-32000)", rpc(-32000, "insufficient funds for gas * price + value"), "InsufficientFundsError"],
		["a wallet without the send method (-32601)", rpc(-32601), "MethodNotFoundRpcError"],
		["a wallet that does not support the send method (-32004)", rpc(-32004), "MethodNotSupportedRpcError"],
		["a provider without the send method (4200)", rpc(4200), "UnsupportedProviderMethodError"],
	])("reads %s as a send never made", async (_, failure, source) => {
		const { e } = await sendFailing(failure)
		expect(e).toBeInstanceOf(BridgeClientError)
		expect(e).toMatchObject({ code: "RPC_FAILED", source })
	})

	it("reads viem's chain check before the request as CHAIN_MISMATCH, with nothing asked of the wallet", async () => {
		const { e, sends } = await sendFailing(rpc(-32000, "insufficient funds"), 1)
		expect(e).toBeInstanceOf(BridgeClientError)
		expect(e).toMatchObject({ code: "CHAIN_MISMATCH" })
		expect(sends).toEqual([])
	})

	it.each([
		["a nonce the node refused", rpc(-32000, "nonce too low")],
		["a transaction the node already holds", rpc(-32000, "already known")],
		["an underpriced replacement", rpc(-32000, "replacement transaction underpriced")],
		["any other -32000 text", rpc(-32000, "the node is unhappy")],
		["invalid parameters (-32602)", rpc(-32602)],
		["the guard's may-have-sent (4100)", rpc(4100)],
		["a disconnected provider (4900)", rpc(4900)],
		["a provider off the chain (4901)", rpc(4901)],
		["an internal error (-32603)", rpc(-32603)],
		["an uncoded failure", new Error("socket hang up")],
		["insufficient funds under invalid parameters (-32602)", rpc(-32602, "insufficient funds for gas * price + value")],
		["insufficient funds inside an internal error (-32603)", rpc(-32603, "relay: insufficient funds for gas * price + value")],
		["insufficient funds inside an uncoded failure", new Error("relay timed out; one node said insufficient funds")],
	])("keeps %s as UNCERTAIN", async (_, failure) => {
		const { e } = await sendFailing(failure)
		expect(e).toBeInstanceOf(BridgeClientError)
		expect(e).toMatchObject({ code: "UNCERTAIN", l1TxHash: undefined })
	})

	it("keeps a never-made class as UNCERTAIN when anything but viem's send wrappers sits above it", async () => {
		const named = (name: string, cause?: unknown) => Object.assign(new Error("x", { cause }), { name })
		for (const inner of ["InsufficientFundsError", "ChainMismatchError", "MethodNotFoundRpcError"]) {
			const e = await walletSend(() =>
				Promise.reject(named("ContractFunctionExecutionError", named("RelayTimeout", named(inner)))),
			).catch((x: unknown) => x)
			expect(e, inner).toMatchObject({ code: "UNCERTAIN" })
		}
	})
})

describe("ragequitPayload", () => {
	it("calls the hub's ragequit for the deployment's token, paid by the SponsoredFPC", async () => {
		const p = await ragequitPayload(D, { payee: getAddress(RQ.payee), amount: BigInt(RQ.amount), label: BigInt(RQ.label) })
		const call = p.calls.find((x) => x.name === "ragequit")
		expect(call?.to.toString()).toBe(HUB)
		expect(call?.args.map((a) => a.toBigInt())).toEqual([BigInt(TOKEN), BigInt(RQ.payee), BigInt(RQ.amount), BigInt(RQ.label)])
		expect(p.feePayer?.equals(await sponsoredFpcAddress())).toBe(true)
		expectSeedFor(p, TOKEN)
	})

	const refused = vectors.rejections
		.filter((r) => r.fn === "ragequitContent")
		.map(
			(r) =>
				[r.name, { payee: payeeOf(r.args.payee!), amount: BigInt(r.args.amount!), label: BigInt(r.args.label!) }, r.error] as const,
		)
	it.each([
		...refused,
		["the portal as payee", { payee: PORTAL, amount: 1n, label: 1n }, "PayeeIsPortal"] as const,
		[
			"a mixed-case payee whose checksum fails",
			{ payee: "0x000000000000000000000000000000000000BeeF", amount: 1n, label: 1n },
			"PayeeChecksum",
		] as const,
	])("refuses %s before building", async (_, a, source) => {
		await expect(ragequitPayload(D, a)).rejects.toMatchObject({ code: "SPEND_MISMATCH", source })
	})
})

describe("assertExitPayee", () => {
	it.each([
		["all lowercase", "0x000000000000000000000000000000000000beef"],
		["all uppercase", "0x000000000000000000000000000000000000BEEF"],
		["checksummed", "0x000000000000000000000000000000000000bEEF"],
	] as const)("accepts a payee %s, as the address parser that encodes it does", (_, payee) => {
		expect(() => assertExitPayee(PORTAL, payee)).not.toThrow()
	})
})
