/**
 * The policy suite's signer: the stand-in enclave behind the local host (`scripts/local-signer.ts`), registered on the
 * attached stack's enclave registry, and the client's half of its framed requests, a validity request sealed as a
 * wallet seals one.
 */
import * as net from "node:net"
import { L1_TO_L2_MSG_TREE_HEIGHT } from "@aztec-labs/constants"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { MembershipWitness } from "@aztec-labs/foundation/trees"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { deriveMasterNullifierHidingSecretKey } from "@aztec-labs/stdlib/keys"
import { type BlockHeader, type Tx, type TxHash, TxStatus } from "@aztec-labs/stdlib/tx"
import { waitForTx } from "@aztec-labs/aztec.js/node"
import { deriveNuloAccountKeys } from "@nulo-sh/wallet-crypto"
import { noteHashNonce, uniqueNoteHash } from "@pp/bridge-spec/aztec/notes"
import { spendNullifier } from "@pp/tee-policy/binder"
import { siloedLabelledNote } from "@pp/tee-policy/notes"
import { s1Signer } from "@pp/tee-policy/s1"
import { decodeTxEffectHint } from "@pp/tee-policy/tx-effect-hint"
import { DEV_ENCLAVE_KEY } from "@pp/tee-signer"
import { privateKeyToAccount } from "viem/accounts"
import type { CreatedNote, ExitEntry, SettleRequestV2, SignedValidityV1, SpentNote, ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import { SettleV2Schema } from "@pp/tee-policy/requests"
import { openResponse, sealRequest } from "@pp/tee-seal"
import { type Address, createPublicClient, type Hex, hexToBytes, http, keccak256, parseAbi } from "viem"
import { registerLocalEnclave } from "../../../../scripts/deploy/local-tee"
import { startLocalSigner } from "../../../../scripts/local-signer"
import { anvilAccount } from "@pp/pool-client/testing"
import type { Cosign } from "../../../../src/client/exits-chain"
import { bridgeNode } from "../../../../src/client/node-transport"
import { type SettlePublicParts, s1In } from "../../../../src/client/settle-request"
import { readTeePin, teePinInputOf } from "../../../../src/client/tee-pin"
import { receiptFor } from "../../../../src/chain/tx-effect"
import { sponsored } from "../../../../src/client/payload"
import type { ExitTicket } from "../../../../src/client/types"
import {
	type CreationNode,
	claimsValidityRequest,
	creationOf,
	outputsOf,
	publishedS1,
	ragequitValidityRequest,
	type SimulatedEffects,
	validityLinkOf,
	withS1,
} from "../../../../src/client/validity-request"
import { rollupEndpointsOf } from "../../../../src/generation-bindings"
import { withOneOutputSeed } from "../../../../src/output-seed"
import { type Account, fundedIndex, oweBeats, send } from "./actors"
import { type exitKit, oneTransaction } from "./exit-kit"
import type { AttachedStack } from "./stack"

/** A signer's answer: what it signed, or the code it refused with (its own or its host's). */
export type Answer<T> = { ok: true; result: T } | { ok: false; error: string }

/** Longer than the heartbeat takes, once owed beats, to mine the two L1 blocks that make a proven archive final. */
const FINAL_WAIT_MS = 60_000

const PORTAL_READS = parseAbi(["function ROLLUP() view returns (address)"])

const frame = (text: string) => {
	const body = Buffer.from(text)
	const head = Buffer.alloc(4)
	head.writeUInt32BE(body.length, 0)
	return Buffer.concat([head, body])
}

/** One framed request to `port` on loopback, and the text of the one framed response. */
function roundTrip(port: number, bytes: Buffer): Promise<string> {
	return new Promise((resolve, reject) => {
		let held = Buffer.alloc(0)
		const socket = net.connect(port, "127.0.0.1", () => socket.write(bytes))
		socket.on("data", (chunk) => {
			held = Buffer.concat([held, chunk])
			if (held.length >= 4 && held.length >= 4 + held.readUInt32BE(0)) {
				socket.end()
				resolve(held.subarray(4, 4 + held.readUInt32BE(0)).toString())
			}
		})
		socket.once("error", reject)
		socket.once("close", () => reject(new Error("the signer closed the connection unanswered")))
	})
}

/** A 32-byte word as the enclave's JSON writes one. */
const word = (v: unknown, name: string): Hex => {
	if (typeof v !== "string" || !/^0x[0-9a-f]{64}$/i.test(v)) throw new Error(`the attestation's ${name} is not a 32-byte word`)
	return v.toLowerCase() as Hex
}

/** The stand-in enclave's keys as it attests them, in the form the registry registers, and its signing address. */
async function attestedKeys(port: number) {
	const answer = JSON.parse(await roundTrip(port, frame(jsonStringify({ method: "getAttestation" }))))
	if (!answer.ok) throw new Error(`the signer refused getAttestation: ${answer.error}`)
	const u = answer.result?.userData ?? {}
	const keys = {
		pubKeyX: word(u.publicKeyX, "publicKeyX"),
		pubKeyY: word(u.publicKeyY, "publicKeyY"),
		encPubKeyX: word(u.encPubKeyX, "encPubKeyX"),
		encPubKeyY: word(u.encPubKeyY, "encPubKeyY"),
	}
	const address = `0x${keccak256(`0x${keys.pubKeyX.slice(2)}${keys.pubKeyY.slice(2)}`).slice(-40)}` as Address
	return { keys, address }
}

/**
 * The stand-in enclave and its host, started for the attached stack with a new key, which the portal takes only once
 * `register` puts it on the stack's enclave registry. Its host admits a settle only under the archive the rollup proved
 * by L1's finalized block, and only for this registry. `signatureLimit` caps its key's signatures (`startLocalSigner`).
 * `close` stops the host and the enclave's process group, `pid` its leader.
 */
export async function startPolicySigner(m: AttachedStack, o: { signatureLimit?: number } = {}) {
	const teeRegistry = m.bridge.teeRegistry
	if (!teeRegistry) throw new Error("the attached stack's manifest pins no enclave registry")
	const reader = createPublicClient({ transport: http(m.l1Rpc), ccipRead: false })
	const rollup = await reader.readContract({ address: m.bridge.portal, abi: PORTAL_READS, functionName: "ROLLUP" })
	const signer = await startLocalSigner({ reader, rollup, teeRegistries: [teeRegistry] }, { host: "127.0.0.1", port: 0 }, o)
	try {
		const { keys, address } = await attestedKeys(signer.port)
		const register = async () =>
			registerLocalEnclave({ l1Rpc: m.l1Rpc, account: anvilAccount(await fundedIndex(m)), teeRegistry, keys, address })
		/** `req`'s co-signature, or the code it was refused with. */
		async function cosignSettle(req: SettleRequestV2): Promise<Answer<Cosign>> {
			const answer = JSON.parse(await roundTrip(signer.port, frame(jsonStringify({ method: "cosignSettle", params: req }))))
			return answer.ok ? { ok: true, result: await SettleV2Schema.parseAsync(answer.result) } : answer
		}
		/**
		 * `req` sealed once, as a wallet seals it, to the encryption key the registry holds for this signer, so only after
		 * `register`. Each call of the result sends that same ciphertext, which the host alone sees, and opens the answer:
		 * `req`'s S1, or the code it was refused with.
		 */
		async function sealValidity(req: ValidityRequestV1): Promise<() => Promise<Answer<SignedValidityV1>>> {
			const pin = teePinInputOf(m, await rollupEndpointsOf(bridgeNode(m.aztecNode)))
			if (!pin) throw new Error("the attached stack's manifest pins no enclave")
			const key = await readTeePin(pin, address)
			if (!key.ok) throw new Error(`the signer's pin reads ${key.refusal}`)
			const plaintext = new TextEncoder().encode(`{"method":"signValidity","params":${jsonStringify(req)}}`)
			const sealed = await sealRequest({ x: hexToBytes(key.encKey.x), y: hexToBytes(key.encKey.y) }, plaintext)
			const envelope = frame(jsonStringify({ method: "encrypted", payload: Buffer.from(sealed.payload).toString("base64") }))
			return async () => {
				const outer = JSON.parse(await roundTrip(signer.port, envelope))
				if (!outer.ok) return outer
				const inner = await openResponse(sealed.responseKey, Buffer.from(outer.ciphertext, "base64"))
				return JSON.parse(new TextDecoder().decode(inner))
			}
		}
		/** `req`'s S1, or the code it was refused with, sealed afresh (`sealValidity`). */
		const signValidity = async (req: ValidityRequestV1) => (await sealValidity(req))()
		/**
		 * `req`'s co-signature once the host takes its archive. The host reads the rollup at L1's finalized block, two
		 * behind the latest on the stack's anvil, and an idle stack mines nothing: a checkpoint proven in the newest block
		 * stays unfinalized until more work comes. So each refusal for an unproven archive first owes the heartbeat beats.
		 */
		async function cosignSettleOnceFinal(req: SettleRequestV2): Promise<Answer<Cosign>> {
			for (const end = Date.now() + FINAL_WAIT_MS; ; ) {
				const answer = await cosignSettle(req)
				if (answer.ok || answer.error !== "ARCHIVE_UNPROVEN" || Date.now() > end) return answer
				await oweBeats(m)
				await new Promise((r) => setTimeout(r, 2_000))
			}
		}
		return {
			address,
			port: signer.port,
			pid: signer.pid,
			register,
			sealValidity,
			signValidity,
			cosignSettle,
			cosignSettleOnceFinal,
			close: signer.close,
		}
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

export type PolicySigner = Awaited<ReturnType<typeof startPolicySigner>>

/**
 * A settle request whose S1 parts are placeholders: the public parts of a transaction that published no S1, as a
 * client that skips its own S1 check would send them. The signer must refuse it on the missing S1 before it reads them.
 */
export function withoutS1(parts: Omit<SettlePublicParts, "effect">): SettleRequestV2 {
	const { archiveMembershipWitness: w, txEffectsHints } = parts.tx
	const archive = { header: txEffectsHints.txBlockHeader, siblingPath: w.siblingPath }
	const leaf = MembershipWitness.empty(L1_TO_L2_MSG_TREE_HEIGHT)
	return { ...parts, anchor: archive, reg: { archive, leaf } }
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
async function linkOn(k: Kit) {
	const node = bridgeNode(k.m.aztecNode)
	const { rollupVersion } = await rollupEndpointsOf(node)
	return { node, link: await validityLinkOf({ manifest: k.m, rollupVersion, reader: k.chain, node }) }
}

/** `signer`'s S1 for `request`, as the transaction publishes it. */
async function signedS1(k: Kit, signer: ValiditySigner, request: ValidityRequestV1, what: string) {
	const answer = await signer.signValidity(request)
	if (!answer.ok) throw new Error(`the policy signer refused ${what}: ${answer.error}`)
	return publishedS1(k.chain, request.core.teeRegistry, answer.result, request)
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
 * `k.bridged`'s notes, claimed in transactions of up to three claims, each publishing `signer`'s S1 for it. Each
 * simulation's outputs must be its request's (claim i mints output i under the transaction's seed), or the case fails.
 */
export async function claimedWithS1(k: Kit, signer: ValiditySigner, deposit: bigint, values: readonly bigint[]) {
	const { receipts, ...rest } = await k.bridged(deposit, values)
	const txs: Awaited<ReturnType<typeof claimTx>>[] = []
	for (let i = 0; i < receipts.length; i += CALLS_PER_TX) txs.push(await claimTx(k, signer, rest, receipts.slice(i, i + CALLS_PER_TX)))
	return { ...rest, link: txs[0]!.link, txs, notes: txs.flatMap((t) => t.notes) }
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

/**
 * The stored notes a simulated transaction spends, each with its creation proven at `anchor`. A note is spent when its
 * nullifier, which only the holder's `nhkM` derives, is one of the transaction's. Test-only: a wallet resolves its own.
 */
async function spentNotes(
	k: Kit,
	holder: Account,
	notes: readonly StoredNote[],
	simulation: Simulation,
	anchor: BlockHeader,
	core: ValidityRequestV1["core"],
): Promise<SpentNote[]> {
	const node = bridgeNode(k.m.aztecNode)
	const token = AztecAddress.fromStringUnsafe(core.token)
	const { secretKey } = await deriveNuloAccountKeys(Fr.fromHexString(holder.secret))
	const nhkM = deriveMasterNullifierHidingSecretKey(secretKey)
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

/** What a simulation or a proof reports of its transaction's effects, as the builder reads them. */
const effectsOf = (p: Tx["data"]): SimulatedEffects => ({
	nullifiers: p.getNonEmptyNullifiers(),
	noteHashes: p.getNonEmptyNoteHashes(),
	l2ToL1Msgs: p.getNonEmptyL2ToL1Msgs(),
})

/**
 * Ragequits of `amounts` under `label` to `payee`, sent from `holder` in one sponsored transaction that publishes
 * `signer`'s S1 for them, funded from `notes`; the transaction's tickets in message order, and the notes `holder` holds
 * after it. Each ragequit of one transaction must spend a note created before it.
 */
export async function ragequitWithS1(
	k: Kit,
	signer: ValiditySigner,
	o: { holder: Account; notes: readonly StoredNote[]; label: bigint; payee: Address; amounts: readonly bigint[] },
) {
	const dev = k.dev()
	const token = AztecAddress.fromStringUnsafe(k.m.bridge.token)
	const calls = await k.ragequitCalls(o.payee, o.label, o.amounts)
	const simulation = await dev.wallet.simulateTx(await sponsored(calls), { from: o.holder.address })
	const anchor = simulation.publicInputs.constants.anchorBlockHeader
	const { node, link } = await linkOn(k)
	const spends = await spentNotes(k, o.holder, o.notes, simulation, anchor, link.core)
	const outputs = outputsOf(simulation, token)
	const exits: ExitEntry[] = o.amounts.map((amount) => ({
		kind: "ragequit",
		payee: o.payee,
		parts: [{ label: new Fr(o.label), amount }],
	}))
	const parts = { outputs, exits, anchor }
	const request = await ragequitValidityRequest(node, link, spends, { ...parts, simulated: effectsOf(simulation.publicInputs) })
	const s1 = await signedS1(k, signer, request, "the ragequits")
	// The proof picks its notes again; the exact transaction sent must make the parts S1 lists, or its exits never settle.
	const proven = await o.holder.prove(await sponsored(await withS1(calls, token, s1, anchor)))
	await ragequitValidityRequest(node, link, spends, { ...parts, simulated: effectsOf(proven.tx.data) })
	await dev.node.sendTx(proven.tx)
	const receipt = await waitForTx(dev.node, proven.txHash, { waitForStatus: TxStatus.PROPOSED })
	const left = o.notes.filter((s) => !spends.some((p) => p.randomness.equals(s.note.randomness)))
	return {
		tickets: await ticketsOf(k, receipt.txHash, o.payee, o.amounts.length),
		notes: [...left, ...outputs.map((note) => ({ note, t0: receipt.txHash }))],
	}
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
