import { OutboxAbi } from "@aztec-foundation/l1-artifacts/OutboxAbi"
import type { EventCursor } from "@aztec-labs/aztec.js/events"
import { BlockNumber, type EpochNumber } from "@aztec-labs/foundation/branded-types"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { type AbiType, decodeFunctionSignature, type EventMetadataDefinition, EventSelector } from "@aztec-labs/stdlib/abi"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { BlockHash } from "@aztec-labs/stdlib/block"
import { computeL2ToL1MessageHash } from "@aztec-labs/stdlib/hash"
import type { AztecNode, BlockResponse } from "@aztec-labs/stdlib/interfaces/client"
import {
	computeEpochOutHash,
	computeL2ToL1MembershipWitness,
	getL2ToL1MessageLeafId,
	type OutboxRootsReader,
} from "@aztec-labs/stdlib/messaging"
import { type ExecutionPayload, TxHash, type TxReceipt, TxStatus } from "@aztec-labs/stdlib/tx"
import { exitContentV1, ragequitContentV1 } from "@pp/bridge-spec"
import { type CosignExitV2, exitIdOf } from "@pp/bridge-spec/cosign"
import {
	type Abi,
	type Account,
	type Address,
	bytesToHex,
	type ContractFunctionArgs,
	type ContractFunctionReturnType,
	decodeFunctionResult,
	encodeFunctionData,
	getAbiItem,
	getAddress,
	type Hash,
	type Hex,
	hexToBigInt,
	isAddressEqual,
	isHash,
	numberToHex,
	parseAbi,
	type PublicClient,
	type WalletClient,
} from "viem"
import { tokenBridgeHubArtifact } from "../artifacts"
import { PROCESSOR_PORTAL_ABI } from "../factory-abi"
import { guarded, innermostSource, neverSent, walletRefusal } from "./boundary"
import type { ClientDeployment } from "./deployment"
import { BridgeClientError } from "./errors"
import { allPages, type ExitPin, type ExitReads, type ExitWitness, messageIndices, settledAt, settleWith } from "./exits"
import { type EffectAnchorer, type EffectPin, namesTx, PinHeaderMissingError, receiptFor } from "../chain/tx-effect"
import { BlockNotServedError, isNotServed, retryLagging } from "./lagging"
import { publicEventsPage } from "./public-events"
import { ragequitCalls } from "./ragequit-payload"
import type { FinalWindows, ScanMemory } from "./final-windows"
import { windowedLogs } from "./resolve"
import type { ClientTiming } from "./timing"
import { onceFulfilled } from "./once"
import type { ExitTicket } from "./types"
import type { PolicyExitCosigner } from "./policy-signer"
import type { SettleRequestContext } from "./settle-request"

const EXIT_SETTLED = getAbiItem({ abi: PROCESSOR_PORTAL_ABI, name: "ExitSettled" })

export { assertExitPayee } from "./ragequit-payload"

/** What a ticket says, without where it was found. */
export type TicketBody = ExitTicket extends infer T ? (T extends ExitTicket ? Omit<T, "l2TxHash" | "messageIndexInTx"> : never) : never

/** A ready ticket's Outbox proof, and the header `at` it was read at. */
export type ExitProof = ExitWitness & {
	numCheckpointsInEpoch: bigint
	leafIndex: bigint
	path: Hex[]
	at: ExitPin
	/** Under a policy co-signer, the L1 finalized header whose Outbox root also covers the ticket; its request is built there. */
	final?: ExitPin
}

/** An enclave's 65-byte signature over a cosign v2 digest (`@pp/bridge-spec/cosign`). */
export type ExitCosigner = { signExit(c: CosignExitV2): Promise<Hex> }
export type { PolicyExitCosigner }

/** Makes a policy co-signer over the client's checked context (`exitCosignerOf`). */
export type ExitCosignerFactory = (ctx: SettleRequestContext) => PolicyExitCosigner

/** What a client takes as its co-signer: one ready to use, or a factory of a policy one. */
export type ClientCosigner = ExitCosigner | PolicyExitCosigner | ExitCosignerFactory

/** A structured copy of `v`, frozen at every depth, so nothing that holds it or the original can change the other. */
function frozenCopy<T>(v: T): T {
	const freeze = (x: unknown) => {
		if (typeof x !== "object" || x === null || Object.isFrozen(x)) return
		Object.freeze(x)
		for (const y of Object.values(x)) freeze(y)
	}
	const copy = structuredClone(v)
	freeze(copy)
	return copy
}

/**
 * `made`'s `cosignTicket`, read once and bound to it, as a co-signer of its own: a later change to `made` cannot take it
 * out of the policy path, whose tickets wait for L1 finality (`exitReads`).
 * @throws BridgeClientError `COSIGNER_MISSING`, source `CosignerInvalid`, when it is not a function
 */
function policyCosigner(made: unknown): PolicyExitCosigner {
	const cosignTicket = (made as { cosignTicket?: unknown } | null | undefined)?.cosignTicket
	if (typeof cosignTicket !== "function") throw new BridgeClientError("COSIGNER_MISSING", { source: "CosignerInvalid" })
	const ask = cosignTicket as PolicyExitCosigner["cosignTicket"]
	return Object.freeze({ cosignTicket: (t: ExitTicket, at: ExitPin) => ask.call(made, t, at) })
}

/**
 * The co-signer exit contexts carry for a client's `given` one: `given` itself, or what its factory makes. The factory
 * runs once, when `checked` first resolves, over a frozen copy of its deployment (a record of primitives) and the same
 * reader and node; its result, or its failure, is kept for every later call.
 * @throws BridgeClientError `COSIGNER_MISSING`, source `CosignerInvalid`, when the result's `cosignTicket` is not a
 *   function; whatever `checked` or the factory throws
 */
export function exitCosignerOf(
	given: ClientCosigner | undefined,
	checked: () => Promise<SettleRequestContext>,
): () => Promise<ExitCosigner | PolicyExitCosigner | undefined> {
	if (typeof given !== "function") return async () => given
	let made: Promise<PolicyExitCosigner> | undefined
	return async () => {
		const { deployment, reader, node } = await checked()
		made ??= (async () => policyCosigner(given(Object.freeze({ deployment: frozenCopy(deployment), reader, node }))))()
		return made
	}
}

/** The portal's last settle argument. */
export type Cosign = { checkpointNumber: bigint; exitId: Hex; signature: Hex }

/**
 * The id the portal pays a ticket's exit under, from its transaction's hash and its message's index there alone.
 * @throws SpecRangeError when the hash is not a field element or the index is not below `MAX_L2_TO_L1_MSGS_PER_TX`
 */
export const ticketExitId = (t: Pick<ExitTicket, "l2TxHash" | "messageIndexInTx">): Hex => exitIdOf(t.l2TxHash, t.messageIndexInTx)

export type ExitNode = Pick<
	AztecNode,
	| "getPublicLogsByTags"
	| "getTxReceipt"
	| "getL2ToL1Messages"
	| "getBlock"
	| "getCheckpointsData"
	| "getChainTips"
	| "getBlockData"
	| "getBlockHashMembershipWitness"
	| "getTxEffectMembershipWitness"
>

export type ExitReader = Pick<PublicClient, "getLogs" | "request" | "simulateContract" | "waitForTransactionReceipt">

/** `timing` bounds the settle's receipt wait and spaces the retries of a lagging backend. */
export type ExitContext = {
	deployment: ClientDeployment
	reader: ExitReader
	node: ExitNode
	timing: ClientTiming
	/**
	 * Without one, a settle that would send fails with `COSIGNER_MISSING`: no portal pays an unsigned exit. A blind one
	 * (`signExit`) is taken only by a local dev signer; a policy one checks each exit from its settle request, built at
	 * L1's finalized header, and a ticket reads ready for it only once a root covers the ticket there too.
	 */
	cosigner?: ExitCosigner | PolicyExitCosigner
	/** Proves a ticket's transaction effect at the anchor its events were read at. */
	effects: Pick<EffectAnchorer, "anchored" | "ancestor">
	/** The client's finalized portal windows, which a paid ticket's settlement scan reads above. */
	windows?: FinalWindows
}

const TICKET_EVENTS = { ragequit: "RagequitTicket", public: "PublicExitTicket" } as const

type TicketKind = keyof typeof TICKET_EVENTS

/** Each ticket event's selector and field layout, as the committed hub artifact declares them. */
export const ticketEvents: () => Promise<Record<TicketKind, EventMetadataDefinition>> = onceFulfilled(async () => {
	const events = (tokenBridgeHubArtifact.outputs.structs.events ?? []) as Extract<AbiType, { kind: "struct" }>[]
	const of = async (name: string): Promise<EventMetadataDefinition> => {
		const abiType = events.find((e) => e.path.endsWith(`::${name}`))
		if (!abiType) throw new BridgeClientError("DEPLOYMENT_MISMATCH", { source: "TicketEventMissing" })
		// The signature reads only each field's name and type; visibility is a function parameter's.
		const fields = abiType.fields as Parameters<typeof decodeFunctionSignature>[1]
		return {
			eventSelector: await EventSelector.fromSignature(decodeFunctionSignature(name, fields)),
			abiType,
			fieldNames: abiType.fields.map((f) => f.name),
		}
	}
	return { ragequit: await of(TICKET_EVENTS.ragequit), public: await of(TICKET_EVENTS.public) }
})

/** The Outbox message a ticket's exit sent: the hub to the portal, carrying the v1 exit content. */
export function exitMessageHash(d: Pick<ClientDeployment, "hub" | "portal" | "chainId" | "rollupVersion">, t: TicketBody): Fr {
	const content = t.kind === "ragequit" ? ragequitContentV1(t) : exitContentV1(t)
	return computeL2ToL1MessageHash({
		l2Sender: AztecAddress.fromStringUnsafe(d.hub),
		l1Recipient: EthAddress.fromString(d.portal),
		content: new Fr(content),
		rollupVersion: new Fr(d.rollupVersion),
		chainId: new Fr(d.chainId),
	})
}

/**
 * The hub's `ragequit` of `amount` under `label` to `payee`, paid by the SponsoredFPC, for the
 * holder's wallet to send. The burn takes the label's largest notes first; see `ragequitChunks`.
 * @throws BridgeClientError `SPEND_MISMATCH` naming the refused field in `source`: a payee that is
 * zero, wider than 160 bits, mixed-case with a failing checksum, or the portal (which the hub
 * refuses), an amount of zero or of 2^128 or more, a label of zero or of the field modulus or more
 */
export function ragequitPayload(d: ClientDeployment, a: { payee: Address; amount: bigint; label: bigint }): Promise<ExecutionPayload> {
	return guarded(() => ragequitCalls(d, a))
}

const integer = (v: unknown): bigint => BigInt(String(v))

function bodyOf(kind: TicketKind, e: Record<string, unknown>): TicketBody {
	const common = { token: String(e.token), payee: getAddress(String(e.payee)), amount: integer(e.amount) }
	return kind === "ragequit" ? { kind, ...common, label: integer(e.label) } : { kind, ...common }
}

/**
 * A ticket event as the hub emitted it: what it says, its transaction, its L2 block's number and hash, and the node's
 * tip every page of its listing was anchored at.
 */
export type TicketEvent = { body: TicketBody; tx: Hex; block: number; blockHash: Hex; anchor: EffectPin }

type Found = TicketEvent

type LogsQuery = Parameters<AztecNode["getPublicLogsByTags"]>[0]
/** A block the node must hold to answer: a backend that has not reached it fails the query rather than answer short. */
type LogAnchor = Exclude<LogsQuery["referenceBlock"], undefined>

async function found(
	c: ExitContext,
	kind: TicketKind,
	fromBlock: BlockNumber | undefined,
	anchor: LogAnchor & { number: BlockNumber; hash: BlockHash },
): Promise<Found[]> {
	const def = (await ticketEvents())[kind]
	const contractAddress = AztecAddress.fromStringUnsafe(c.deployment.hub)
	// Every page carries the same anchor.
	const node = { getPublicLogsByTags: (q: LogsQuery) => c.node.getPublicLogsByTags({ ...q, referenceBlock: anchor }) }
	const toBlock = BlockNumber(anchor.number + 1)
	const events = await allPages(async (afterEvent: EventCursor | undefined) => {
		const page = await publicEventsPage<Record<string, unknown>>(node, def, { contractAddress, fromBlock, toBlock, afterEvent })
		return { items: page.events, next: page.next }
	})
	const at = { number: Number(anchor.number), hash: anchor.hash.toString() }
	return events.map((e) => ({
		body: bodyOf(kind, e.event),
		tx: e.metadata.txHash.toString() as Hex,
		block: Number(e.metadata.l2BlockNumber),
		blockHash: e.metadata.l2BlockHash.toString() as Hex,
		anchor: at,
	}))
}

/**
 * The node's receipt for `tx`, with its effect when the node has one.
 * @throws BridgeClientError `RPC_INCONSISTENT` when the receipt, or its effect, names another transaction
 */
async function receiptOf(c: ExitContext, tx: Hex) {
	const receipt = await receiptFor(c.node, TxHash.fromString(tx))
	if (!receipt) throw new BridgeClientError("RPC_INCONSISTENT")
	return receipt
}

/** Whether `receipt`'s effect stands at the anchor `group`'s listing was read at. */
async function standsAt(c: ExitContext, group: readonly TicketEvent[], tx: Hex, receipt: TxReceipt): Promise<boolean> {
	const pin = group[0]?.anchor
	if (!pin) return true
	try {
		return (await c.effects.anchored(pin, TxHash.fromString(tx), receipt)) === "ok"
	} catch (e) {
		if (e instanceof PinHeaderMissingError) return false
		throw e
	}
}

/**
 * One transaction's tickets, each with its index among the transaction's own messages. `group` is
 * ticket events of `tx` in emission order, holding every event with each body it holds (one payee's
 * events qualify): identical bodies take the transaction's matching messages in turn. The messages are
 * read from the effect once it stands at the listing's anchor, and an event with no matching message
 * left in it is not a ticket: one stray event leaves the rest of the listing readable.
 * @throws BridgeClientError `RPC_INCONSISTENT` when the receipt names another transaction, is of another
 * block than the events by hash or number (an inclusion on another fork can order the messages otherwise),
 * or its effect does not stand at the listing's anchor
 */
export async function exitTicketsInTx(c: ExitContext, tx: Hex, group: readonly TicketEvent[]): Promise<ExitTicket[]> {
	const receipt = await receiptOf(c, tx)
	if (!receipt.txEffect) throw new BridgeClientError("RPC_INCONSISTENT")
	const at = receipt.blockHash?.toString().toLowerCase()
	if (group.some((f) => f.blockHash.toLowerCase() !== at || f.block !== receipt.blockNumber))
		throw new BridgeClientError("RPC_INCONSISTENT")
	if (!(await standsAt(c, group, tx, receipt))) throw new BridgeClientError("RPC_INCONSISTENT")
	const messages = receipt.txEffect.l2ToL1Msgs.map((m) => m.toString() as Hex)
	const indices = messageIndices(
		group.map((f) => exitMessageHash(c.deployment, f.body).toString() as Hex),
		messages,
	)
	return group.flatMap((f, i) => {
		const index = indices[i]
		return index === undefined ? [] : [{ ...f.body, l2TxHash: tx, messageIndexInTx: index }]
	})
}

/**
 * The hub's ticket events for the deployment's token from L2 block `fromBlock` (default: the first)
 * to the node's proposed tip, optionally only those paying `payee`, ordered by block. One chain-tips
 * answer gives both that tip and the finalized block, so both are of one branch; every page is anchored
 * at the tip's hash, so a backend without it fails the read. `finalized` is capped at the tip: every
 * event at or below it is in the answer and is final, and carries the finalized block as its anchor, so a
 * later reorg of the tip leaves it readable; that block is first proven in the tip's archive.
 * @throws BridgeClientError `RPC_INCONSISTENT` when the tips name no proposed block or no finalized one, name a
 * finalized block other than the genesis without its hash, or one that is not an ancestor of the tip
 */
export async function exitTicketEvents(
	c: ExitContext,
	a: { payee?: Address; fromBlock?: bigint },
): Promise<{ events: TicketEvent[]; finalized: number }> {
	const tips = await c.node.getChainTips()
	const finalized = tips?.finalized?.block?.number
	if (!tips?.proposed?.hash || typeof tips.proposed.number !== "number" || typeof finalized !== "number") {
		throw new BridgeClientError("RPC_INCONSISTENT")
	}
	const anchor = { number: tips.proposed.number, hash: BlockHash.fromString(tips.proposed.hash) }
	assertOneBranch(tips.finalized.block, anchor)
	const from = a.fromBlock === undefined ? undefined : BlockNumber(Number(a.fromBlock))
	// One kind after the other: a listing is one request at a time, and a failure stops it.
	const all: Found[] = []
	for (const kind of ["ragequit", "public"] as const) all.push(...(await found(c, kind, from, anchor)))
	const token = AztecAddress.fromStringUnsafe(c.deployment.token)
	const kept = all.filter(
		(f) => AztecAddress.fromStringUnsafe(f.body.token).equals(token) && (!a.payee || isAddressEqual(f.body.payee, a.payee)),
	)
	const final = kept.some((f) => f.block <= finalized) ? await finalAnchor(c, tips.finalized.block, anchor) : undefined
	const events = kept.map((f) => (final && f.block <= final.number ? { ...f, anchor: final } : f)).sort((x, y) => x.block - y.block)
	return { events, finalized: Math.min(finalized, anchor.number) }
}

/**
 * What a tips answer can state without a read: an honest node names every block but the genesis by hash, and its
 * finalized block at the tip's height is the tip.
 * @throws BridgeClientError `RPC_INCONSISTENT` otherwise
 */
function assertOneBranch(block: { number: number; hash: string }, tip: { number: number; hash: BlockHash }): void {
	if (block.number > 0 && !block.hash) throw new BridgeClientError("RPC_INCONSISTENT")
	if (block.number === tip.number && block.hash && !BlockHash.fromString(block.hash).equals(tip.hash))
		throw new BridgeClientError("RPC_INCONSISTENT")
}

/**
 * The finalized block as an anchor once it is proven in the tip's archive; at or above the tip, the tip is itself
 * final and stays the anchor.
 * @throws BridgeClientError `RPC_INCONSISTENT` when the block is not an ancestor of the tip
 */
async function finalAnchor(
	c: ExitContext,
	block: { number: number; hash: string },
	tip: { number: number; hash: BlockHash },
): Promise<EffectPin | undefined> {
	if (block.number >= tip.number || !block.hash) return undefined
	const hash = BlockHash.fromString(block.hash)
	const header = await c.effects.ancestor({ number: tip.number, hash: tip.hash.toString() }, hash).catch((e: unknown) => {
		if (e instanceof PinHeaderMissingError) return "absent" as const
		throw e
	})
	if (typeof header === "string" || header.getBlockNumber() !== block.number) throw new BridgeClientError("RPC_INCONSISTENT")
	return { number: block.number, hash: hash.toString() }
}

/** Ticket events grouped by transaction, in the order each transaction first appears. */
export function byTransaction(events: readonly TicketEvent[]): [Hex, TicketEvent[]][] {
	const byTx = new Map<Hex, TicketEvent[]>()
	for (const e of events) byTx.set(e.tx, [...(byTx.get(e.tx) ?? []), e])
	return [...byTx]
}

/**
 * The hub's exit tickets for the deployment's token, from L2 block `fromBlock` (default: the first)
 * on, optionally only those paying `payee`: chain data alone. One ticket per message, so identical
 * exits in one transaction stay distinct; an event that no message of its transaction's effect carries is skipped.
 * @throws BridgeClientError `RPC_INCONSISTENT` when a ticket's transaction effect does not stand at the listing's anchor
 */
export async function exitTickets(c: ExitContext, a: { payee?: Address; fromBlock?: bigint }): Promise<ExitTicket[]> {
	const { events } = await exitTicketEvents(c, a)
	const out: ExitTicket[] = []
	for (const [tx, group] of byTransaction(events)) out.push(...(await exitTicketsInTx(c, tx, group)))
	return out
}

type OutboxView = "getRoots" | "hasMessageBeenConsumedAtEpoch"

/** A view of `to` at `at`'s hash (EIP-1898), so the state read is that header's whichever backend serves it. */
export async function viewAt(
	c: { reader: Pick<ExitReader, "request"> },
	at: ExitPin,
	to: Address,
	abi: Abi,
	functionName: string,
	args: readonly unknown[] = [],
) {
	const data = encodeFunctionData({ abi, functionName, args } as never)
	const out = await c.reader.request({ method: "eth_call", params: [{ to, data }, { blockHash: at.hash }] })
	return decodeFunctionResult({ abi, functionName, data: out } as never) as unknown
}

const outboxAt = async <const fn extends OutboxView>(
	c: ExitContext,
	at: ExitPin,
	functionName: fn,
	args: ContractFunctionArgs<typeof OutboxAbi, "view", fn>,
): Promise<ContractFunctionReturnType<typeof OutboxAbi, "view", fn>> =>
	(await viewAt(c, at, c.deployment.outbox, OutboxAbi, functionName, args as readonly unknown[])) as never

/** The rollup views a settle's archive is checked with. */
export const ROLLUP_READS = parseAbi([
	"function getProvenCheckpointNumber() view returns (uint256)",
	"function archiveAt(uint256) view returns (bytes32)",
])

/** What a settle at `at` is checked against: the portal's enclave registry, and its rollup's proven checkpoint and archive root. */
export type ProvenArchive = { teeRegistry: Address; checkpointNumber: bigint; archiveRoot: Hex }

/** The portal's registry and rollup, the rollup's proven checkpoint and that checkpoint's archive root, all read at `at`. */
export async function provenArchiveAt(
	c: { reader: Pick<ExitReader, "request">; deployment: Pick<ClientDeployment, "portal"> },
	at: ExitPin,
): Promise<ProvenArchive> {
	const portal = (fn: "TEE_REGISTRY" | "ROLLUP") => viewAt(c, at, c.deployment.portal, PROCESSOR_PORTAL_ABI, fn) as Promise<Address>
	const [teeRegistry, rollup] = await Promise.all([portal("TEE_REGISTRY"), portal("ROLLUP")])
	const checkpointNumber = (await viewAt(c, at, rollup, ROLLUP_READS, "getProvenCheckpointNumber")) as bigint
	const archiveRoot = (await viewAt(c, at, rollup, ROLLUP_READS, "archiveAt", [checkpointNumber])) as Hex
	return { teeRegistry, checkpointNumber, archiveRoot }
}

/**
 * The co-signature for settling `t` with `w`. A blind co-signer signs against the proven archive at `w.at`, the
 * header the witness was built at: the Outbox root proving the ticket is there, so the checkpoint holding its
 * transaction is proven and in that archive; the root may cover only part of its epoch. The exit id is the ticket's
 * own (`ticketExitId`); the digest names no Outbox leaf, so the signature would pay at any leaf carrying the message.
 * A policy co-signer builds its own settle request for `t` at `w.final`, the L1 finalized header whose root covered
 * the ticket when it read ready, and derives the exit id from the proven effect.
 * @throws BridgeClientError `COSIGNER_MISSING` without a cosigner, before any read
 */
async function cosignFor(c: ExitContext, t: ExitTicket, w: ExitProof): Promise<Cosign> {
	if (!c.cosigner) throw new BridgeClientError("COSIGNER_MISSING")
	// The signer's host checks the request's archive at L1's finalized block, and the enclave answers an exit's repeat
	// with its first co-signature, so the request names the archive proven there, never a newer one a reorg could drop.
	// The header readiness was read at, not a fresh read a lagging replica could answer with an older one.
	if ("cosignTicket" in c.cosigner) return c.cosigner.cosignTicket(t, w.final ?? (await finalHeader(c)))
	const { teeRegistry, checkpointNumber, archiveRoot } = await provenArchiveAt(c, w.at)
	const messageHash = exitMessageHash(c.deployment, t).toString() as Hex
	// The client names the exit id and message here, which only a blind local signer may accept: a policy signer
	// derives both from the verified effect itself.
	const exitId = ticketExitId(t)
	const signature = await c.cosigner.signExit({ teeRegistry, archiveRoot, messageHash, exitId })
	return { checkpointNumber, exitId, signature }
}

/** The header at `block`; a backend that does not serve it yet throws {@link BlockNotServedError}. */
async function headerAt(c: ExitContext, block: bigint | "latest" | "finalized"): Promise<ExitPin> {
	const tag = typeof block === "bigint" ? numberToHex(block) : block
	const h = await c.reader.request({ method: "eth_getBlockByNumber", params: [tag, false] })
	if (!h?.hash || h.number === null) throw new BlockNotServedError(block)
	return { number: hexToBigInt(h.number), hash: h.hash }
}

/** L1's finalized header, retried while the backend serves none. */
const finalHeader = (c: ExitContext): Promise<ExitPin> =>
	retryLagging(c.timing.pollingIntervalMs, () => headerAt(c, "finalized"), isNotServed)

/** The header at `block`, retried while the backend lags; `RPC_INCONSISTENT` unless its hash is `hash`. */
async function assertCanonical(c: ExitContext, block: bigint, hash: Hash | null): Promise<void> {
	const h = await retryLagging(c.timing.pollingIntervalMs, () => headerAt(c, block), isNotServed)
	if (!hash || h.hash.toLowerCase() !== hash.toLowerCase()) throw new BridgeClientError("RPC_INCONSISTENT")
}

/** The Outbox's roots for an epoch at `at`, read through the client's own L1 reader. */
const rootsOf = (c: ExitContext, at: ExitPin): OutboxRootsReader => ({
	getRoots: async (epoch: EpochNumber) => (await outboxAt(c, at, "getRoots", [BigInt(epoch)])).map((r) => Fr.fromString(r)),
})

/**
 * The ticket's witness once the Outbox holds a root covering it at `at`. A ticket whose transaction
 * the node dropped, or whose message index names another message, is not this deployment's exit.
 * The witness's leaf follows the positions the node reports, and an identical exit (same payee, amount
 * and label) elsewhere would pass the Outbox's root check, so a witness is returned only from reads that
 * agree (`agreeing`). This catches inconsistent answers, such as a receipt left from before a reorg once the
 * node serves the new block. A node that answers falsely but consistently (a forged body, or checkpoints
 * reordered and renumbered with headers to match) still passes: only the Outbox's root is anchored on Ethereum.
 * @throws BridgeClientError `RPC_INCONSISTENT` when the receipt names another transaction, or a witness is
 * built, or its build fails, from reads that disagree
 */
async function proofOf(c: ExitContext, t: ExitTicket, at: ExitPin): Promise<ExitProof | undefined> {
	const receipt = await receiptOf(c, t.l2TxHash)
	if (receipt.status === TxStatus.DROPPED) throw new BridgeClientError("TICKET_NOT_FOUND")
	if (!receipt.txEffect) return undefined
	const hash = exitMessageHash(c.deployment, t)
	if (!receipt.txEffect.l2ToL1Msgs[t.messageIndexInTx]?.equals(hash)) throw new BridgeClientError("TICKET_NOT_FOUND")
	const { node, agree } = witnessReads(c, t.l2TxHash, receipt)
	const roots = rootsOf(c, at)
	let rootsRead = false
	const outbox: OutboxRootsReader = {
		getRoots: async (epoch) => {
			const held = await roots.getRoots(epoch)
			rootsRead = true
			return held
		},
	}
	// The checks keep a witness from being built out of reads that disagree, so they apply only where one is
	// built; elsewhere the ticket reads as proving, since reads near the tip, a moment apart, disagree honestly.
	let w: Awaited<ReturnType<typeof computeL2ToL1MembershipWitness>>
	try {
		w = await computeL2ToL1MembershipWitness(node, outbox, hash, receipt, t.messageIndexInTx)
	} catch (err) {
		// Past the roots, the SDK throws only while building; reads that disagree are reported as such, whatever
		// failed the build.
		if (rootsRead && !agree()) throw new BridgeClientError("RPC_INCONSISTENT")
		throw err
	}
	if (!w) return undefined
	if (!agree()) throw new BridgeClientError("RPC_INCONSISTENT")
	return {
		epoch: BigInt(w.epochNumber),
		leafId: getL2ToL1MessageLeafId(w),
		numCheckpointsInEpoch: BigInt(w.numCheckpointsInEpoch),
		leafIndex: w.leafIndex,
		path: w.siblingPath.toBufferArray().map((b) => bytesToHex(b)),
		at,
	}
}

/** Whether the Outbox had consumed the witness's `(epoch, leafId)` at `at`. */
const consumedAt = (c: ExitContext, w: ExitWitness, at: ExitPin) => outboxAt(c, at, "hasMessageBeenConsumedAtEpoch", [w.epoch, w.leafId])

/** Whether the portal had paid the ticket's exit id at `at`. */
const paidAt = async (c: ExitContext, t: ExitTicket, at: ExitPin) =>
	(await viewAt(c, at, c.deployment.portal, PROCESSOR_PORTAL_ABI, "exitPaid", [ticketExitId(t)])) === true

/**
 * Another group member's proof at `at`. A member whose transaction the node no longer holds, as after a reorg of an
 * unfinalized block, has no canonical leaf there, so it neither frees nor takes one.
 */
const memberProof = (c: ExitContext, x: ExitTicket, at: ExitPin) =>
	proofOf(c, x, at).catch((e: unknown) => {
		if (e instanceof BridgeClientError && e.code === "TICKET_NOT_FOUND") return undefined
		throw e
	})

const sameTicket = (a: ExitTicket, b: ExitTicket) =>
	a.l2TxHash.toLowerCase() === b.l2TxHash.toLowerCase() && a.messageIndexInTx === b.messageIndexInTx

/**
 * Every ticket carrying `t`'s message (same kind, payee, amount and label), from the deployment's first block, in
 * listing order: by block, then by message index.
 */
async function identicalGroup(c: ExitContext, t: ExitTicket): Promise<ExitTicket[]> {
	const message = exitMessageHash(c.deployment, t)
	const { events } = await exitTicketEvents(c, { payee: t.payee })
	const same = events.filter((e) => exitMessageHash(c.deployment, e.body).equals(message))
	const out: ExitTicket[] = []
	for (const [tx, group] of byTransaction(same)) out.push(...(await exitTicketsInTx(c, tx, group)))
	return out
}

/**
 * The witness a settle of unpaid `t` uses at `at`: its own leaf while the Outbox has not consumed it. An identical
 * exit's settle can consume that leaf, and the portal pays an exit id at any leaf carrying its message, so `t` then
 * takes a leaf of its group that a paid member left unconsumed: the k-th displaced member, in listing order, takes
 * the k-th free leaf, so no two members take one leaf. Each settle pays one id and consumes one leaf, so free leaves
 * number the displaced members; one whose root is not posted yet leaves its taker proving.
 * @throws BridgeClientError `RPC_INCONSISTENT` when `t` is displaced but the node's listing does not hold it
 */
async function settleWitness(c: ExitContext, t: ExitTicket, at: ExitPin): Promise<ExitProof | undefined> {
	const own = await proofOf(c, t, at)
	if (!own || !(await consumedAt(c, own, at))) return own
	const displaced: ExitTicket[] = []
	const free: ExitProof[] = []
	for (const x of await identicalGroup(c, t)) {
		if (sameTicket(x, t)) {
			displaced.push(x)
			continue
		}
		const w = await memberProof(c, x, at)
		if (!w) continue
		const [paid, consumed] = await Promise.all([paidAt(c, x, at), consumedAt(c, w, at)])
		if (!paid && consumed) displaced.push(x)
		else if (paid && !consumed) free.push(w)
	}
	const k = displaced.findIndex((x) => sameTicket(x, t))
	if (k < 0) throw new BridgeClientError("RPC_INCONSISTENT")
	return free[k]
}

type FullBlock = BlockResponse<{ includeTransactions: true }>
type Checkpoints = Awaited<ReturnType<ExitNode["getCheckpointsData"]>>
type EpochMessages = Awaited<ReturnType<ExitNode["getL2ToL1Messages"]>>
type Placement = { blockHash?: { toString(): string }; txIndexInBlock?: number }

/**
 * The node the witness reads, keeping each answer, and `agree`: whether those answers agree (`agreeing`).
 * The witness reads the block without its body; the same read asks for it, so no request is added.
 */
function witnessReads(c: ExitContext, tx: Hex, receipt: Placement) {
	const seen: Partial<Seen> = {}
	const node: Parameters<typeof computeL2ToL1MembershipWitness>[0] = {
		getL2ToL1Messages: async (epoch) => (seen.messages = await c.node.getL2ToL1Messages(epoch)),
		getTxReceipt: c.node.getTxReceipt.bind(c.node),
		getBlock: (async (n: Parameters<ExitNode["getBlock"]>[0]) =>
			(seen.block = await c.node.getBlock(n, { includeTransactions: true }))) as ExitNode["getBlock"],
		getCheckpointsData: async (q) => (seen.checkpoints = await c.node.getCheckpointsData(q)),
	}
	return { node, agree: () => agreeing(seen, tx, receipt) }
}

type Seen = { block: FullBlock | undefined; checkpoints: Checkpoints; messages: EpochMessages }

/**
 * Whether the witness's reads agree with the receipt and each other: the block carries the receipt's hash
 * and holds `tx` at the receipt's index; the checkpoint list, its tail included, is numbered consecutively;
 * the block lies in its checkpoint at its index; and that checkpoint's epoch out hash, which the node's header
 * accumulates over the epoch's checkpoints through it, is the message list's through the same index. That last
 * check binds the list index the SDK takes for the block's checkpoint to the message list's prefix; lists that
 * differ only in length past it agree.
 */
function agreeing(seen: Partial<Seen>, tx: Hex, receipt: Placement): boolean {
	const { block, checkpoints = [], messages = [] } = seen
	if (!block || !atPosition(block, tx, receipt)) return false
	const first = checkpoints[0]?.checkpointNumber ?? 0
	if (!checkpoints.every((cp, i) => cp.checkpointNumber === first + i)) return false
	// The SDK's own lookup, so this is the index it builds at.
	const at = checkpoints.findIndex((cp) => cp.checkpointNumber === block.checkpointNumber)
	const cp = checkpoints[at]
	if (!cp || !inItsCheckpoint(block, cp)) return false
	return computeEpochOutHash(messages.slice(0, at + 1)).equals(cp.header.epochOutHash)
}

/** Whether `block` lies in `cp`'s blocks at its `indexWithinCheckpoint`, where the SDK takes the block's place from. */
function inItsCheckpoint(block: FullBlock, cp: Checkpoints[number]): boolean {
	const at = Number(block.number) - Number(cp.startBlock)
	return at >= 0 && at < cp.blockCount && at === Number(block.indexWithinCheckpoint)
}

/** Whether `block` carries the receipt's hash and holds `tx` at the receipt's index; the node's schema lets it omit the body. */
function atPosition(block: FullBlock, tx: Hex, receipt: Placement): boolean {
	const body: FullBlock["body"] | undefined = block.body
	const at = receipt.txIndexInBlock === undefined ? undefined : body?.txEffects[receipt.txIndexInBlock]
	return namesTx(at?.txHash, tx) && block.hash.toString().toLowerCase() === receipt.blockHash?.toString().toLowerCase()
}

/** Whether a settle event pays what the ticket's message carries; a public exit settles under label 0. */
const paysTicket = (t: ExitTicket, e: { payee?: Address; amount?: bigint; label?: bigint }): boolean =>
	e.payee !== undefined && isAddressEqual(e.payee, t.payee) && e.amount === t.amount && e.label === (t.kind === "ragequit" ? t.label : 0n)

/**
 * The chain reads `exitState` and `settleWith` run on: the portal's `exitPaid` and its `ExitSettled`, both under
 * the ticket's exit id. Every read is at the decision's pin, L1's latest header; under a policy co-signer a witness
 * also needs a root at L1's finalized header.
 */
export function exitReads(c: ExitContext): ExitReads<ExitProof> {
	const d = c.deployment
	return {
		pin: (floor = 0n) =>
			retryLagging(
				c.timing.pollingIntervalMs,
				async () => {
					const h = await headerAt(c, "latest")
					if (h.number < floor) throw new BlockNotServedError(floor)
					return h
				},
				isNotServed,
			),
		holds: (at) => assertCanonical(c, at.number, at.hash),
		witness: async (t, at) => {
			const w = await settleWitness(c, t, at)
			// A policy co-signer signs only an archive L1 has finalized, so its tickets wait until the ticket's own root
			// is there, which puts its transaction in the archive proven at that header.
			if (!w || !c.cosigner || !("cosignTicket" in c.cosigner)) return w
			const final = await finalHeader(c)
			return (await proofOf(c, t, final)) ? { ...w, final } : undefined
		},
		settledTx: async (t, at) => {
			const exitId = ticketExitId(t)
			const find = async (memory?: ScanMemory) => {
				const window = async (fromBlock: bigint, toBlock: bigint) => {
					const logs = await c.reader.getLogs({ address: d.portal, event: EXIT_SETTLED, args: { exitId }, fromBlock, toBlock })
					// A backend that ignores the topic filter answers other exits' events too.
					return logs.filter((l) => l.args.exitId?.toLowerCase() === exitId)
				}
				const [log] = await windowedLogs(d.deployBlock, at.number, true, window, memory)
				if (!log) return null
				// The enclave co-signs an exit id only with the message at that index of that transaction, which commits to
				// payee, amount and label.
				if (!paysTicket(t, log.args)) throw new BridgeClientError("RPC_INCONSISTENT")
				await assertCanonical(c, log.blockNumber, log.blockHash)
				return log.transactionHash
			}
			// Asked only of a paid ticket, whose settlement emitted its event: none found contradicts the answer.
			if (!c.windows) return find()
			return c.windows.scan(c.reader, `settled:${d.portal}:${d.deployBlock}:${exitId}`, at.number, find, (tx) => tx !== null)
		},
		paid: (t, at) => paidAt(c, t, at),
	}
}

/**
 * A collect's send. Awaited inside the try: a wallet client can throw before it returns a promise.
 * Anything but the user's no and a send that went nowhere (`neverSent`) may follow a broadcast, so it is
 * `UNCERTAIN`, and so is an answer that is no hash. A send read as never made can be repeated: the portal
 * pays each ticket once, so a wrong reading costs a reverted transaction's gas.
 */
export async function walletSend(write: () => Promise<Hash>): Promise<Hash> {
	let hash: unknown
	try {
		hash = await write()
	} catch (e) {
		throw walletRefusal(e) ?? neverSent(e) ?? new BridgeClientError("UNCERTAIN", innermostSource(e))
	}
	if (typeof hash !== "string" || !isHash(hash)) throw new BridgeClientError("UNCERTAIN")
	return hash
}

/** The portal's settle calldata for a ready ticket, as a direct settle sends it. */
export function settleData(t: ExitTicket, w: ExitProof, cosign: Cosign): Hex {
	const proof = [w.epoch, w.numCheckpointsInEpoch, w.leafIndex, w.path, cosign] as const
	return t.kind === "ragequit"
		? encodeFunctionData({ abi: PROCESSOR_PORTAL_ABI, functionName: "settleRagequit", args: [t.payee, t.amount, t.label, ...proof] })
		: encodeFunctionData({ abi: PROCESSOR_PORTAL_ABI, functionName: "settlePublicExit", args: [t.payee, t.amount, ...proof] })
}

/** Each ready ticket's co-signature, in order. */
export const cosignAll = (c: ExitContext, ready: readonly { t: ExitTicket; w: ExitProof }[]): Promise<Cosign[]> =>
	Promise.all(ready.map((x) => cosignFor(c, x.t, x.w)))

/**
 * The wallet's account, once it is on the deployment's chain.
 * @throws BridgeClientError `RPC_FAILED` without an account; `CHAIN_MISMATCH` on another chain
 */
export async function settlingAccount(c: ExitContext, l1: WalletClient): Promise<Account> {
	const { account, chain } = l1
	if (!account) throw new BridgeClientError("RPC_FAILED", { source: "AccountNotFoundError" })
	if ((await l1.getChainId()) !== c.deployment.chainId || (chain && chain.id !== c.deployment.chainId))
		throw new BridgeClientError("CHAIN_MISMATCH")
	return account
}

async function sendSettle(c: ExitContext, l1: WalletClient, account: Account, t: ExitTicket, w: ExitProof): Promise<Hash> {
	const base = { address: c.deployment.portal, abi: PROCESSOR_PORTAL_ABI, account } as const
	const proof = [w.epoch, w.numCheckpointsInEpoch, w.leafIndex, w.path, await cosignFor(c, t, w)] as const
	const chain = l1.chain ?? null
	if (t.kind === "ragequit") {
		const call = { ...base, functionName: "settleRagequit", args: [t.payee, t.amount, t.label, ...proof] } as const
		await c.reader.simulateContract(call)
		return walletSend(() => l1.writeContract({ ...call, chain }))
	}
	const call = { ...base, functionName: "settlePublicExit", args: [t.payee, t.amount, ...proof] } as const
	await c.reader.simulateContract(call)
	return walletSend(() => l1.writeContract({ ...call, chain }))
}

/** The reader's receipt for `hash`, or `null` for none in time and for one that names no transaction, which no receipt lacks. */
export async function namedReceipt(c: ExitContext, hash: Hash) {
	const r = await c.reader.waitForTransactionReceipt({ hash, timeout: c.timing.receiptTimeoutMs }).catch(() => null)
	return r && typeof r.transactionHash === "string" && isHash(r.transactionHash) ? r : null
}

/**
 * Settles a ready ticket from `l1`, or returns the transaction that already settled it. The result is
 * always the transaction of the portal's `ExitSettled` under the ticket's exit id. The
 * reading of a send that went nowhere assumes `l1` sends to one endpoint; a transport that tries several
 * in turn voids it.
 * @throws BridgeClientError `CHAIN_MISMATCH` when the wallet is on another chain at the call;
 * `RPC_FAILED` with source `UserRejectedRequestError` when the user refuses the send (`walletRefusal`
 * states what that is taken to prove), and with viem's class as source, or `CHAIN_MISMATCH`, for a send
 * that went nowhere (`neverSent`); `EXIT_NOT_READY` while no Outbox root covers it; `TICKET_NOT_FOUND`;
 * `UNCERTAIN` with `l1TxHash` when the send has no receipt in time or the event read after it fails, and
 * without one when the wallet's send fails any other way; `MINED_UNREAD` with `l1TxHash` when the send
 * mined with success but no `ExitSettled` was read; `REVERTED`; `COSIGNER_MISSING` when a send is needed
 * and the context has no cosigner
 */
export async function settle(c: ExitContext, t: ExitTicket, l1: WalletClient): Promise<Hash> {
	const account = await settlingAccount(c, l1)
	const io = exitReads(c)
	return settleWith(io, t, async (w) => {
		const hash = await sendSettle(c, l1, account, t, w)
		const receipt = await namedReceipt(c, hash)
		// A failed read after the broadcast must not lose its hash; the caller re-reads the ticket later.
		const settled = await settledAt(io, t, receipt?.blockNumber).catch(() => undefined)
		if (settled) return settled
		// A receipt for another hash is the wallet's replacement of this send: what mined is not ours to judge.
		const own = receipt?.transactionHash.toLowerCase() === hash.toLowerCase()
		if (!receipt || !own || settled === undefined) throw new BridgeClientError("UNCERTAIN", { l1TxHash: hash })
		throw new BridgeClientError(receipt.status === "success" ? "MINED_UNREAD" : "REVERTED", { l1TxHash: hash })
	})
}
