/**
 * The policy suite's signer: the stand-in enclave behind the local host (`scripts/local-signer.ts`), registered on the
 * attached stack's enclave registry, and the client's half of its framed requests, a validity request sealed as a
 * wallet seals one.
 */
import { L1_TO_L2_MSG_TREE_HEIGHT } from "@aztec-labs/constants"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { MembershipWitness } from "@aztec-labs/foundation/trees"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { deriveMasterNullifierHidingSecretKey } from "@aztec-labs/stdlib/keys"
import type { NoteDao } from "@aztec-labs/stdlib/note"
import { type BlockHeader, type ExecutionPayload, type TxHash, TxStatus } from "@aztec-labs/stdlib/tx"
import { waitForTx } from "@aztec-labs/aztec.js/node"
import { noteHashNonce, uniqueNoteHash } from "@pp/bridge-spec/aztec/notes"
import type { ValidityV1 } from "@pp/bridge-spec/aztec/validity"
import { spendNullifier } from "@pp/tee-policy/binder"
import { siloedLabelledNote } from "@pp/tee-policy/notes"
import { s1Signer } from "@pp/tee-policy/s1"
import { decodeTxEffectHint } from "@pp/tee-policy/tx-effect-hint"
import { DEV_ENCLAVE_KEY } from "@pp/tee-signer"
import { VALIDITY_REQUEST_BUCKETS } from "@pp/tee-seal"
import { privateKeyToAccount } from "viem/accounts"
import type {
	ArchiveWitness,
	CreatedNote,
	ExitEntry,
	SettleRequestV2,
	SignedValidityV1,
	SpentNote,
	ValidityRequestV1,
} from "@pp/tee-policy/policy-signer"
import { type Address, createPublicClient, type Hash, type Hex, http, parseAbi } from "viem"
import { registerLocalEnclave } from "../../../../scripts/deploy/local-tee"
import { attestedKeys, roundTrip } from "../../../../scripts/deploy/stack-signer"
import { startLocalSigner } from "../../../../scripts/local-signer"
import { STACK_X_PAGE_ORIGIN } from "../../../../scripts/stack-x"
import { anvilAccount } from "@pp/pool-client/testing"
import { type BridgeClient, bridgeClientOver, clientIo } from "../../../../src/client/bridge-client"
import type { Cosign, PolicyExitCosigner } from "../../../../src/client/exits-chain"
import type { ExitPin } from "../../../../src/client/exits"
import { bridgeNode } from "../../../../src/client/node-transport"
import { type SettlePublicParts, s1In } from "../../../../src/client/settle-request"
import { readTeePin, teePinInputOf } from "../../../../src/client/tee-pin"
import { receiptFor } from "../../../../src/chain/tx-effect"
import { sponsored } from "../../../../src/client/payload"
import {
	cosignSettle,
	httpSigner,
	type SignerAnswer,
	type SignerTransport,
	signerAddress,
	signValiditySealed,
} from "../../../../src/client/policy-signer"
import type { ExitTicket } from "../../../../src/client/types"
import {
	type CreationNode,
	claimsValidityRequest,
	creationOf,
	outputsOf,
	publishedS1,
	ragequitValidityRequest,
	sealForEnclave,
	signerInAnchor,
	simulatedEffectsOf as effectsOf,
	validityLinkOf,
	withS1,
} from "../../../../src/client/validity-request"
import { creationTxAt } from "../../../../src/client/validity-request/creation"
import { labelledTokenArtifact } from "../../../../src/artifacts"
import { rollupEndpointsOf } from "../../../../src/generation-bindings"
import { withOneOutputSeed } from "../../../../src/output-seed"
import { memoryStore } from "../../../../src/test/client-fakes"
import { type Account, type Device, fundedIndex, type Holder, oweBeats, send } from "./actors"
import { type exitKit, oneTransaction, type RagequitPart } from "./exit-kit"
import type { AttachedStack } from "./stack"

/** A signer's answer: what it signed, or the code it refused with (its own or its host's). */
export type Answer<T> = SignerAnswer<T>

/** Longer than the heartbeat takes, once owed beats, to mine the two L1 blocks that make a proven archive final. */
const FINAL_WAIT_MS = 60_000

const PORTAL_READS = parseAbi(["function ROLLUP() view returns (address)"])
const ROLLUP_TIPS = parseAbi([
	"function getPendingCheckpointNumber() view returns (uint256)",
	"function getProvenCheckpointNumber() view returns (uint256)",
])

/** The framed TCP host on loopback `port`, as a transport. */
const tcpSigner =
	(port: number): SignerTransport =>
	(payload) =>
		roundTrip(port, payload)

/**
 * The enclave the suite asks for S1s and co-signatures, whose signing key `address` names. `register` puts that key on
 * the attached stack's enclave registry; `close` stops what the suite started of it.
 */
export type PolicySigner = {
	address: Address
	register: () => Promise<unknown>
	sealValidity: (req: ValidityRequestV1) => Promise<() => Promise<Answer<SignedValidityV1>>>
	signValidity: (req: ValidityRequestV1) => Promise<Answer<SignedValidityV1>>
	cosignSettle: (req: SettleRequestV2) => Promise<Answer<Cosign>>
	cosignSettleOnceFinal: (req: SettleRequestV2) => Promise<Answer<Cosign>>
	close: () => Promise<void>
}

/** What the suite sends the enclave behind `t`, whose signing key `address` names. */
function requestsTo(m: AttachedStack, t: SignerTransport, address: Address) {
	/**
	 * `req` sealed once, as a wallet seals it, to the encryption key the registry holds for this signer, so only once it
	 * is registered. Each call of the result sends that same ciphertext, which the host alone sees, and opens the answer:
	 * `req`'s S1, or the code it was refused with.
	 */
	async function sealValidity(req: ValidityRequestV1): Promise<() => Promise<Answer<SignedValidityV1>>> {
		const pin = teePinInputOf(m, await rollupEndpointsOf(bridgeNode(m.aztecNode)))
		if (!pin) throw new Error("the attached stack's manifest pins no enclave")
		const key = await readTeePin(pin, address)
		if (!key.ok) throw new Error(`the signer's pin reads ${key.refusal}`)
		const sealed = await sealForEnclave(key.encKey, req)
		// enc (65 bytes) and the AEAD tag (16) around a plaintext padded to its bucket.
		if (!VALIDITY_REQUEST_BUCKETS.some((b) => sealed.payload.length === b + 81)) {
			throw new Error(`a sealed request of ${sealed.payload.length} bytes is no bucket's length`)
		}
		return () => signValiditySealed(t, sealed)
	}
	const settle = (req: SettleRequestV2) => cosignSettle(t, req)
	/**
	 * `req`'s co-signature once the host takes its archive. The host reads the rollup at L1's finalized block, two
	 * behind the latest on the stack's anvil, and an idle stack mines nothing: a checkpoint proven in the newest block
	 * stays unfinalized until more work comes. So each refusal for an unproven archive first owes the heartbeat beats.
	 */
	async function cosignSettleOnceFinal(req: SettleRequestV2): Promise<Answer<Cosign>> {
		for (const end = Date.now() + FINAL_WAIT_MS; ; ) {
			const answer = await settle(req)
			if (answer.ok || answer.error !== "ARCHIVE_UNPROVEN" || Date.now() > end) return answer
			await oweBeats(m)
			await new Promise((r) => setTimeout(r, 2_000))
		}
	}
	/** `req`'s S1, or the code it was refused with, sealed afresh (`sealValidity`). */
	const signValidity = async (req: ValidityRequestV1) => (await sealValidity(req))()
	return { sealValidity, signValidity, cosignSettle: settle, cosignSettleOnceFinal }
}

/** Longer than a beat takes to start once owed: a head that holds this long is an idle stack's. */
const IDLE_MS = 6_000

/** Returns once `t` reads ready for `payer`, owing the heartbeat beats while it waits: an idle stack mines nothing. */
export async function readyFor(m: AttachedStack, payer: BridgeClient, t: ExitTicket): Promise<void> {
	for (const end = Date.now() + FINAL_WAIT_MS; (await payer.exitStatus(t)) !== "ready"; ) {
		if (Date.now() > end) throw new Error("the ticket never read ready for its payer")
		await oweBeats(m)
		await new Promise((r) => setTimeout(r, 2_000))
	}
}

/**
 * A client on `m` whose settles `cosigner` signs, and each header its L1 reader is answered for L1's finalized tag, for
 * requests started after `record()`: each is marked as it starts, so a read begun before then never counts.
 */
export function payerRecordingFinalized(m: AttachedStack, cosigner: PolicyExitCosigner) {
	const io = clientIo(m, memoryStore().store)
	const served: ExitPin[] = []
	let recording = false
	const request = (async (args: { method: string; params?: unknown[] }, options?: unknown) => {
		const marked = recording
		const answer: unknown = await io.reader.request(args as never, options as never)
		const { method, params } = args
		const header = answer as { number?: Hex; hash?: Hash } | null
		if (marked && method === "eth_getBlockByNumber" && params?.[0] === "finalized" && header?.number && header.hash)
			served.push({ number: BigInt(header.number), hash: header.hash })
		return answer
	}) as typeof io.reader.request
	const payer = bridgeClientOver(m, { ...io, reader: { ...io.reader, request } }, { cosigner })
	return {
		payer,
		served,
		record: () => {
			recording = true
		},
	}
}

/** `m`'s rollup checkpoints, pending or proven, read at an L1 block or at L1's finalized block. */
async function rollupTipsOf(m: AttachedStack) {
	const reader = createPublicClient({ transport: http(m.l1Rpc), ccipRead: false })
	const rollup = await reader.readContract({ address: m.bridge.portal, abi: PORTAL_READS, functionName: "ROLLUP" })
	const tip = (
		functionName: "getPendingCheckpointNumber" | "getProvenCheckpointNumber",
		at: { blockNumber: bigint } | { blockTag: "finalized" },
	) => reader.readContract({ address: rollup, abi: ROLLUP_TIPS, functionName, ...at })
	return { reader, tip }
}

/** The rollup's proven checkpoint at L1 block `blockNumber`. */
export const provenCheckpointAt = async (m: AttachedStack, blockNumber: bigint): Promise<bigint> =>
	(await rollupTipsOf(m)).tip("getProvenCheckpointNumber", { blockNumber })

/**
 * Returns once one head shows a proof L1 has not finalized, no checkpoint awaiting its proof, and then holds for
 * `IDLE_MS`: setup under which a request built at the latest block names a proof the signer's host does not take yet.
 * The quiet interval is observed, not proven: a beat still reading the node can land later. A proof in flight is waited
 * for; a head with nothing fresh owes beats, whose last block is a proof.
 */
export async function idleWithFreshProof(m: AttachedStack): Promise<void> {
	const { reader, tip } = await rollupTipsOf(m)
	for (const end = Date.now() + FINAL_WAIT_MS; Date.now() < end; ) {
		const head = await reader.getBlockNumber({ cacheTime: 0 })
		const [pending, proven, finalized] = await Promise.all([
			tip("getPendingCheckpointNumber", { blockNumber: head }),
			tip("getProvenCheckpointNumber", { blockNumber: head }),
			tip("getProvenCheckpointNumber", { blockTag: "finalized" }),
		])
		if (pending > proven) await new Promise((r) => setTimeout(r, 1_000))
		else if (proven <= finalized) await oweBeats(m)
		else {
			await new Promise((r) => setTimeout(r, IDLE_MS))
			if ((await reader.getBlockNumber({ cacheTime: 0 })) === head) return
		}
	}
	throw new Error("no idle head held a proof L1 had not finalized")
}

/**
 * The stand-in enclave and its host, started for the attached stack with a new key, which the portal takes only once
 * `register` puts it on the stack's enclave registry. Its host admits a settle only under the archive the rollup proved
 * by L1's finalized block, and only for this registry. `signatureLimit` caps its key's signatures (`startLocalSigner`).
 * `close` stops the host and the enclave's process group, `pid` its leader.
 */
export async function startPolicySigner(
	m: AttachedStack,
	o: { signatureLimit?: number } = {},
): Promise<PolicySigner & { port: number; pid: number }> {
	const teeRegistry = m.bridge.teeRegistry
	if (!teeRegistry) throw new Error("the attached stack's manifest pins no enclave registry")
	const reader = createPublicClient({ transport: http(m.l1Rpc), ccipRead: false })
	const rollup = await reader.readContract({ address: m.bridge.portal, abi: PORTAL_READS, functionName: "ROLLUP" })
	const signer = await startLocalSigner({ reader, rollup, teeRegistries: [teeRegistry] }, { host: "127.0.0.1", port: 0 }, o)
	try {
		const { keys, address } = await attestedKeys(signer.port)
		const register = async () =>
			registerLocalEnclave({ l1Rpc: m.l1Rpc, account: anvilAccount(await fundedIndex(m)), teeRegistry, keys, address })
		const requests = requestsTo(m, tcpSigner(signer.port), address)
		return { address, port: signer.port, pid: signer.pid, register, ...requests, close: signer.close }
	} catch (err) {
		await signer.close()
		throw err
	}
}

/** `startPolicySigner`'s signer, registered. */
export async function policySigner(m: AttachedStack, o: { signatureLimit?: number } = {}) {
	const signer = await startPolicySigner(m, o)
	try {
		await signer.register()
		return signer
	} catch (err) {
		await signer.close()
		throw err
	}
}

/**
 * The experimental stack's own signer, reached as a page reaches it: through its loopback front, under the suite's
 * page origin. The stack registered it and alone stops it, so `register` and `close` do nothing.
 */
async function stackPolicySigner(m: AttachedStack, url: string): Promise<PolicySigner> {
	const t = httpSigner(url, { origin: STACK_X_PAGE_ORIGIN })
	const address = await signerAddress(t)
	const idle = async () => {}
	return { address, register: idle, ...requestsTo(m, t, address), close: idle }
}

/** The suite's signer: the stack's own when its manifest names one, otherwise one `policySigner` starts. */
export const suiteSigner = (m: AttachedStack): Promise<PolicySigner> =>
	m.bridge.signer ? stackPolicySigner(m, m.bridge.signer.url) : policySigner(m)

/**
 * The S1 parts a request names for a transaction that published no S1: that transaction's own block as their archive,
 * and an empty registration leaf. The signer must refuse the missing S1 before it reads either.
 */
function placeholderS1(header: BlockHeader, siblingPath: ArchiveWitness["siblingPath"]) {
	const archive = { header, siblingPath }
	return { archive, reg: { archive, leaf: MembershipWitness.empty(L1_TO_L2_MSG_TREE_HEIGHT) } }
}

/**
 * A settle request whose S1 parts are placeholders: the public parts of a transaction that published no S1, as a
 * client that skips its own S1 check would send them.
 */
export function withoutS1(parts: Omit<SettlePublicParts, "effect">): SettleRequestV2 {
	const { archiveMembershipWitness: w, txEffectsHints } = parts.tx
	const { archive, reg } = placeholderS1(txEffectsHints.txBlockHeader, w.siblingPath)
	return { ...parts, anchor: archive, reg }
}

/**
 * A note the harness holds for its owner, with the transaction that created it. Test-only: PXE 6.0 lists no notes, and
 * a production wallet resolves its own spends.
 */
export type StoredNote = { note: CreatedNote; t0: TxHash }

type Kit = ReturnType<typeof exitKit>
type ValiditySigner = Pick<PolicySigner, "signValidity">

/** The sponsor's payment, three claims or ragequits, and the S1's publication fill an entrypoint's five calls. */
const CALLS_PER_TX = 3

/** The link of every validity request on the kit's stack. */
export async function linkOn(k: Kit) {
	const node = bridgeNode(k.m.aztecNode)
	const { rollupVersion } = await rollupEndpointsOf(node)
	return { node, link: await validityLinkOf({ manifest: k.m, rollupVersion, reader: k.chain, node }) }
}

/** `signer`'s S1 for `request`, as the transaction publishes it. */
export async function signedS1(k: Kit, signer: ValiditySigner, request: ValidityRequestV1, what: string) {
	const answer = await signer.signValidity(request)
	if (!answer.ok) throw new Error(`the policy signer refused ${what}: ${answer.error}`)
	const leaf = await signerInAnchor(k.chain, request.core.teeRegistry, answer.result.signer as Address, request.anchor)
	return publishedS1(leaf, answer.result, request)
}

type Bridged = Awaited<ReturnType<Kit["bridged"]>>

/** One sponsored transaction claiming `receipts`, which publishes `signer`'s S1 for it. */
async function claimTx(k: Kit, signer: ValiditySigner, b: Omit<Bridged, "receipts">, receipts: Bridged["receipts"]) {
	const { client, session, holder } = b
	const token = AztecAddress.fromStringUnsafe(k.m.bridge.token)
	const seed = Fr.random()
	const claims = withOneOutputSeed(oneTransaction(await Promise.all(receipts.map((r) => client.claimPayload(session, r)))), token, seed)
	const simulation = await k.dev().wallet.simulateTx(claims, { from: holder.address })
	const anchor = simulation.publicInputs.constants.anchorBlockHeader
	const { node, link } = await linkOn(k)
	const drafts = await Promise.all(receipts.map((r) => client.claimInput(session, r)))
	const request = await claimsValidityRequest(node, link, drafts, { recipient: holder.address, seed, anchor })
	if (jsonStringify(outputsOf(simulation, token)) !== jsonStringify(request.outputs))
		throw new Error("the simulation wrote other outputs than the request")
	const s1 = await signedS1(k, signer, request, "the claims")
	const receipt = await send(k.dev(), holder.address, await withS1(claims, token, s1, anchor))
	const notes: StoredNote[] = request.outputs.map((note) => ({ note, t0: receipt.txHash }))
	return { link, drafts, receipt, notes }
}

/**
 * `k.bridged`'s notes, to `to` or a fresh account, claimed as {@link claimBridgedWithS1} claims them.
 */
export async function claimedWithS1<H extends Holder = Account>(
	k: Kit,
	signer: ValiditySigner,
	deposit: bigint,
	values: readonly bigint[],
	to?: H,
) {
	return claimBridgedWithS1(k, signer, await k.bridged(deposit, values, to))
}

/**
 * `b`'s receipts claimed in transactions of up to three claims, each publishing `signer`'s S1 for it. Each simulation's
 * outputs must be its request's (claim i mints output i under the transaction's seed), or the case fails.
 */
export async function claimBridgedWithS1<B extends Bridged>(k: Kit, signer: ValiditySigner, b: B) {
	const { receipts, ...rest } = b
	const txs: Awaited<ReturnType<typeof claimTx>>[] = []
	for (let i = 0; i < receipts.length; i += CALLS_PER_TX) txs.push(await claimTx(k, signer, rest, receipts.slice(i, i + CALLS_PER_TX)))
	return { ...rest, link: txs[0]!.link, txs, notes: txs.flatMap((t) => t.notes) }
}

type DebugNotes = {
	getNotes(filter: { contractAddress: AztecAddress; owner: AztecAddress; storageSlot: Fr; scopes: AztecAddress[] }): Promise<NoteDao[]>
}

/**
 * The `LabelledNote`s `holder`'s PXE in `dev` holds, each with the transaction that created it, read after the token
 * syncs for `holder`. Harness-only: it reads the PXE's debug note API through the wallet's internals, which no product
 * path has (PXE 6.0 lists no notes to a wallet's caller, and the token's utilities return values only). Re-check
 * `pxe.debug.getNotes` and `NoteDao`'s fields on every `@aztec-labs` bump.
 */
export async function rediscovered(dev: Device, holder: Holder): Promise<StoredNote[]> {
	const slot = labelledTokenArtifact.storageLayout.private_balances?.slot
	if (!slot) throw new Error("the token's artifact names no private_balances slot")
	const debug = (dev.wallet as unknown as { pxe: { debug: DebugNotes } }).pxe.debug
	const found = await debug.getNotes({ contractAddress: dev.token, owner: holder.address, storageSlot: slot, scopes: [holder.address] })
	return found.map((n) => {
		// `LabelledNote` packs `label`, then `value`.
		const [label, value, ...rest] = n.note.items
		if (!label || !value || rest.length > 0) throw new Error(`a note of ${n.note.items.length} fields in private_balances`)
		return { note: { owner: n.owner, label, value: value.toBigInt(), randomness: n.randomness }, t0: n.txHash }
	})
}

/** `note`'s unique hash in its creating transaction: the one index of T0's note hashes that holds it under its nonce. */
async function uniqueIn(node: CreationNode, s: StoredNote, token: AztecAddress): Promise<bigint> {
	const effect = (await receiptFor(node, s.t0))?.txEffect
	const first = effect?.nullifiers[0]?.toBigInt()
	if (!effect || first === undefined) throw new Error(`the node has no effect for the note's transaction ${s.t0}`)
	const n = s.note
	const siloed = await siloedLabelledNote(
		{ owner: n.owner, label: n.label.toBigInt(), value: n.value, randomness: n.randomness.toBigInt() },
		token,
	)
	for (const [noteIndex, h] of effect.noteHashes.entries()) {
		const unique = await uniqueNoteHash({
			noteNonce: await noteHashNonce({ firstNullifier: first, noteIndex }),
			siloedNoteHash: siloed,
		})
		if (unique === h.toBigInt()) return unique
	}
	throw new Error("the note's creating transaction does not hold it")
}

/** `holder`'s master nullifier hiding key, which binds each of its spends. */
const nhkMOf = (holder: Holder) => deriveMasterNullifierHidingSecretKey(holder.secretKey)

/**
 * The stored notes a simulated transaction spends, each with its creation proven at `anchor`. A note is spent when its
 * nullifier, which only the holder's `nhkM` derives, is one of the transaction's. Test-only: a wallet resolves its own.
 */
export async function spentNotes(
	k: Kit,
	holder: Holder,
	notes: readonly StoredNote[],
	simulation: Simulation,
	anchor: BlockHeader,
	core: ValidityRequestV1["core"],
): Promise<SpentNote[]> {
	const node = bridgeNode(k.m.aztecNode)
	const token = AztecAddress.fromStringUnsafe(core.token)
	const nhkM = nhkMOf(holder)
	// The first nullifier is the transaction's own, drawn again at send; it spends no note.
	const spent = new Set(
		simulation.publicInputs
			.getNonEmptyNullifiers()
			.slice(1)
			.map((n) => n.toBigInt()),
	)
	const out: SpentNote[] = []
	for (const s of notes) {
		if (!spent.has(await spendNullifier(nhkM, token, await uniqueIn(node, s, token)))) continue
		const creation = await creationOf(node, k.chain, core, s.t0, anchor)
		out.push({ ...s.note, owner: holder.completeAddress, binder: { kind: "masterNhk", nhkM }, creation })
	}
	return out
}

type Simulation = { publicInputs: { getNonEmptyNullifiers(): Fr[] } }

export { effectsOf }

/** A ragequit of `notes` held by `holder`: one exit message to `payee` per part, in order. */
type RagequitOf = { holder: Holder; notes: readonly StoredNote[]; payee: Address; parts: readonly RagequitPart[] }

const ragequitExits = (payee: Address, parts: readonly RagequitPart[]): ExitEntry[] =>
	parts.map((p) => ({ kind: "ragequit", payee, parts: [{ label: new Fr(p.label), amount: p.amount }] }))

/**
 * The request for the S1 of one sponsored transaction from `holder` that ragequits each of `parts` to `payee`, in order,
 * funded from `notes`, as simulated; and what sending it needs. The builder runs the policy on it, so the request is one
 * the policy signs.
 */
export async function ragequitRequestOf(k: Kit, o: RagequitOf & { dev?: Device }) {
	const token = AztecAddress.fromStringUnsafe(k.m.bridge.token)
	const calls = await k.ragequitParts(o.payee, o.parts)
	const simulation = await (o.dev ?? k.dev()).wallet.simulateTx(await sponsored(calls), { from: o.holder.address })
	const anchor = simulation.publicInputs.constants.anchorBlockHeader
	const { node, link } = await linkOn(k)
	const spends = await spentNotes(k, o.holder, o.notes, simulation, anchor, link.core)
	const outputs = outputsOf(simulation, token)
	const parts = { outputs, exits: ragequitExits(o.payee, o.parts), anchor }
	const request = await ragequitValidityRequest(node, link, spends, { ...parts, simulated: effectsOf(simulation.publicInputs) })
	return { request, calls, token, anchor, node, link, spends, parts, outputs }
}

/**
 * The request for the S1 of the full ragequit `o`, whose notes were each created by a transaction that published no S1,
 * as a client that skips its own S1 check would send it: `base`'s link proof and anchor, each note's creating effect
 * proven at that anchor, its S1 parts placeholders, and no change. Each note's creating block must be an ancestor of
 * the anchor.
 */
export async function ragequitWithoutS1(k: Kit, base: ValidityRequestV1, o: RagequitOf): Promise<ValidityRequestV1> {
	const node = bridgeNode(k.m.aztecNode)
	const nhkM = nhkMOf(o.holder)
	const spends = await Promise.all(
		o.notes.map(async (s): Promise<SpentNote> => {
			const tx = await creationTxAt(node, s.t0, base.anchor)
			if (tx.anchorRelation.kind !== "txBlockIsAncestorOfAnchor") throw new Error("the note's creating block is the anchor")
			const w = tx.anchorRelation.archiveMembershipWitness
			const { archive, reg } = placeholderS1(tx.txEffectsHints.txBlockHeader, w.siblingPath)
			return {
				...s.note,
				owner: o.holder.completeAddress,
				binder: { kind: "masterNhk", nhkM },
				creation: { tx, reg, s1Anchor: archive },
			}
		}),
	)
	return { ...base, spends, exits: ragequitExits(o.payee, o.parts), outputs: [] }
}

/**
 * Ragequits of `amounts` under `label` to `payee`, sent from `holder` in one sponsored transaction that publishes
 * `signer`'s S1 for them, funded from `notes`; the transaction's tickets in message order, and the notes `holder` holds
 * after it. Each ragequit of one transaction must spend a note created before it. `dev`, by default the kit's, is the
 * device `holder` is registered in.
 */
export async function ragequitWithS1(
	k: Kit,
	signer: ValiditySigner,
	o: {
		holder: Holder
		notes: readonly StoredNote[]
		label: bigint
		payee: Address
		amounts: readonly bigint[]
		dev?: Device
		/** Other token instances whose `emit_validity` publishes the same S1 in the transaction. */
		also?: readonly AztecAddress[]
	},
) {
	const dev = o.dev ?? k.dev()
	const { request, calls, token, anchor, node, link, spends, parts, outputs } = await ragequitRequestOf(k, {
		...o,
		parts: o.amounts.map((amount) => ({ label: o.label, amount })),
	})
	const s1 = await signedS1(k, signer, request, "the ragequits")
	// The proof picks its notes again; the exact transaction sent must make the parts S1 lists, or its exits never settle.
	const proven = await o.holder.prove(await sponsored(await withOthers(await withS1(calls, token, s1, anchor), o.also, s1, anchor)))
	await ragequitValidityRequest(node, link, spends, { ...parts, simulated: effectsOf(proven.tx.data) })
	await dev.node.sendTx(proven.tx)
	const receipt = await waitForTx(dev.node, proven.txHash, { waitForStatus: TxStatus.PROPOSED })
	const left = o.notes.filter((s) => !spends.some((p) => p.randomness.equals(s.note.randomness)))
	return {
		tickets: await ticketsOf(k, receipt.txHash, o.payee, o.amounts.length),
		notes: [...left, ...outputs.map((note) => ({ note, t0: receipt.txHash }))],
	}
}

/** `payload` with each of `others` also publishing `s1`. */
export async function withOthers(
	payload: ExecutionPayload,
	others: readonly AztecAddress[] = [],
	s1: ValidityV1,
	anchor: Parameters<typeof withS1>[3],
): Promise<ExecutionPayload> {
	let p = payload
	for (const other of others) p = await withS1(p, other, s1, anchor)
	return p
}

/** The `count` tickets to `payee` that transaction `tx` sent, in message order. */
export async function ticketsOf(k: Kit, tx: TxHash, payee: Address, count: number): Promise<ExitTicket[]> {
	const hash = tx.toString().toLowerCase()
	const tickets = (await k.client().exitTickets({ payee }))
		.filter((t) => t.l2TxHash.toLowerCase() === hash)
		.sort((a, b) => a.messageIndexInTx - b.messageIndexInTx)
	if (tickets.map((t) => t.messageIndexInTx).join() !== [...Array(count).keys()].join())
		throw new Error(`the transaction's tickets sit at [${tickets.map((t) => t.messageIndexInTx)}], not one per amount`)
	return tickets
}

/**
 * The address of the key that signed the S1 in `req`'s transaction effect, the one the co-signer checks, and whether it
 * is the dev key's: a case reads it back so an exit that settles is known to carry the out-of-process signer's S1.
 */
export async function exitS1Signer(req: SettleRequestV2): Promise<{ address: string; dev: boolean }> {
	const effect = decodeTxEffectHint(req.tx.txEffectsHints.txEffect)
	const address = s1Signer(await s1In(effect, req.core.token))?.address.toLowerCase()
	if (!address) throw new Error("the exit's S1 recovers no key")
	return { address, dev: address === privateKeyToAccount(DEV_ENCLAVE_KEY).address.toLowerCase() }
}
