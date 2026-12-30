/**
 * The canary's three transactions that carry the enclave's S1: the claim, a screened private exit of one unit, and the
 * ragequit of the rest. The holder is fresh, so it holds exactly one protected note at each step; the canary takes that
 * note from the request that created it, never from the wallet's store. Each transaction has one output seed, the same
 * in its simulation and its proof, and its proof is checked against the request before it is sent.
 */
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { deriveMasterNullifierHidingSecretKey } from "@aztec-labs/stdlib/keys"
import type { BlockHeader, ExecutionPayload, TxHash } from "@aztec-labs/stdlib/tx"
import { deriveNuloAccountKeys } from "@nulo-sh/wallet-crypto"
import type { ProvenTx } from "@pp/bridge-core/account"
import { type BridgeReceipt, type BridgeSession, bridgeNode, withOneOutputSeed } from "@pp/bridge-core"
import { SignerUnreachable } from "@pp/bridge-core/policy-signer"
import {
	type CreatedNote,
	claimsAnchor,
	claimsValidityRequest,
	creationOf,
	type ExitEntry,
	outputsOf,
	payloadWithS1,
	ragequitValidityRequest,
	S1AnchorStale,
	screenedValidityRequest,
	type SignedAspLists,
	type SpentNote,
	sealForEnclave,
	simulatedEffectsOf,
	type ValidityRequestV1,
	verifiedAspRecord,
	withS1Anchor,
} from "@pp/bridge-core/validity-request"
import { type AspSnapshot, pathFor, provesAgainst } from "@pp/label-paths"
import type { Hex } from "viem"
import { CanaryError } from "../report"
import { EXIT_AMOUNT } from "./amounts"
import { latestAspRecord, recordFit } from "./asp"
import type { CanaryContext } from "./context"
import type { Burn } from "./exits"
import { type Holder, landed, sendProven } from "./l2"
import { capped } from "./deadline"
import { rereadUntil, sleep } from "./poll"

/** A protected note the holder holds, as the request of the transaction that created it lists it. */
export type Held = { note: CreatedNote; t0: TxHash }

type S1Context = CanaryContext

const RECORD_POLL_MS = 15_000
/** The bot signs every 300 s; two of its periods, and a post's landing, bound the wait for a fitting record. */
const RECORD_BUDGET_MS = 12 * 60_000
/** The pause before a claim anchors again, so a wallet behind its first anchor has synced past the second. */
const ANCHOR_RETRY_PAUSE_MS = 5_000

const tokenOf = (c: S1Context) => AztecAddress.fromStringUnsafe(c.d.bridge.token)
const nodeOf = (c: S1Context) => bridgeNode(c.d.network.aztecNode)

/** The holder's master nullifier hiding key, which binds each of its spends. */
async function nhkMOf(h: Holder) {
	return deriveMasterNullifierHidingSecretKey((await deriveNuloAccountKeys(Fr.fromHexString(h.account.secret))).secretKey)
}

/** `held` as a spend of a request anchored at `anchor`: its creation, and the S1 that created it, proven there. */
async function spentAt(c: S1Context, h: Holder, held: Held, anchor: BlockHeader): Promise<SpentNote> {
	const creation = await creationOf(nodeOf(c), c.l1, c.link.core, held.t0, anchor)
	return { ...held.note, owner: h.account.completeAddress, binder: { kind: "masterNhk", nhkM: await nhkMOf(h) }, creation }
}

/**
 * `payload` publishing the enclave's S1 for `request`, sealed once: a signer that could not be reached is asked once
 * more with the same ciphertext and response key, which the enclave answers from memory without counting it again.
 */
async function signed(c: S1Context, request: ValidityRequestV1, payload: ExecutionPayload, anchor: BlockHeader) {
	const sealed = await sealForEnclave(c.signer.key.encKey, request)
	const o = { signer: c.signer.transport, tee: c.signer.address, sealed, request, reader: c.l1, token: tokenOf(c), payload, anchor }
	return payloadWithS1(o).catch((e: unknown) => {
		if (!(e instanceof SignerUnreachable)) throw e
		c.log("the signer did not answer; asking once more with the same sealed request")
		return payloadWithS1(o)
	})
}

/**
 * Proves `payload` and requires the proof to make what `request` lists, checked by `recheck` on the proof's effects:
 * the proof picks its notes again, and an exit whose notes differ from its S1's never settles.
 */
async function provenAs(h: Holder, payload: ExecutionPayload, recheck: (p: ProvenTx) => Promise<unknown>): Promise<ProvenTx> {
	const proven = await withS1Anchor(() => h.account.prove(payload))
	await recheck(proven).catch((e: unknown) => {
		throw new CanaryError("FAILED", "S1_PROOF_MISMATCH", `the proof does not make what its S1 lists: ${(e as Error).message}`)
	})
	return proven
}

/** Records `proven` as a burn, before its broadcast, then sends it once and requires it to land. */
async function burnSent(c: S1Context, step: string, proven: ProvenTx, burn: Omit<Burn, "txHash" | "block">, t0: number) {
	const b: Burn = { txHash: proven.txHash.toString() as Hex, ...burn }
	c.burns.push(b)
	c.report.push("burns", { txHash: b.txHash, amount: burn.amount, kind: burn.kind })
	const out = await sendProven(c, step, proven, performance.now() - t0)
	landed(out, step)
	b.block = out.receipt.blockNumber === undefined ? undefined : Number(out.receipt.blockNumber)
}

/**
 * The claim of `r` to the deployed holder, in a transaction of its own that publishes the enclave's S1, anchored a
 * little behind the node's tip. A wallet behind that anchor gets one more anchor, which the enclave counts again.
 * @returns the claimed note
 */
export async function claimWithS1(c: S1Context, h: Holder, s: BridgeSession, r: BridgeReceipt): Promise<Held> {
	const token = tokenOf(c)
	const seed = Fr.random()
	const claims = withOneOutputSeed(await c.client.claimPayload(s, r), token, seed)
	const drafts = [await c.client.claimInput(s, r)]
	const once = async () => {
		const anchor = await claimsAnchor(nodeOf(c), c.link, drafts)
		const request = await claimsValidityRequest(nodeOf(c), c.link, drafts, { recipient: h.account.address, seed, anchor })
		const t0 = performance.now()
		const proven = await withS1Anchor(async () => h.account.prove(await signed(c, request, claims, anchor)))
		return { request, proven, provingMs: performance.now() - t0 }
	}
	const { request, proven, provingMs } = await once().catch((e: unknown) => {
		if (!(e instanceof S1AnchorStale)) throw e
		c.log("the wallet was behind the claim's S1 anchor; anchoring once more")
		return sleep(ANCHOR_RETRY_PAUSE_MS).then(once)
	})
	await c.client.checkSponsor(proven.tx.getGasSettings().getFeeLimit().toBigInt())
	landed(await sendProven(c, "claim", proven, provingMs), "claim")
	const [note, ...more] = request.outputs
	if (!note || more.length) throw new CanaryError("FAILED", "CLAIM_OUTPUTS", `the claim's request lists ${request.outputs.length} notes`)
	return { note, t0: proven.txHash }
}

const snapshotOf = (x: SignedAspLists): AspSnapshot => {
	const { sequence, poolRoot, birthRoot } = x.signed.record
	return { sequence, poolRoot, birthRoot, poolLeaves: [...x.lists.pool], birthLeaves: [...x.lists.birth] }
}

type Simulated = Awaited<ReturnType<Holder["device"]["wallet"]["simulateTx"]>>

/** The holder's simulation of `payload`, and the header it is anchored at. */
async function simulated(h: Holder, payload: ExecutionPayload): Promise<{ sim: Simulated; anchor: BlockHeader }> {
	const sim = await h.device.wallet.simulateTx(payload, { from: h.account.address })
	return { sim, anchor: sim.publicInputs.constants.anchorBlockHeader }
}

type Screening = { record: SignedAspLists; payload: ExecutionPayload; sim: Simulated; anchor: BlockHeader }

/**
 * The bot's latest record, the exit built on its path for `label`, and that exit simulated, once the record fits the
 * simulation's anchor and the ASP registry there proves its root: a record signed after the anchor waits for a later
 * block, one too old for the margin waits for the bot's next.
 * @throws CanaryError `ASP_RECORD_TIMEOUT` when none fits within the budget; `LABEL_NOT_LISTED`
 */
async function screening(c: S1Context, h: Holder, label: bigint, seed: Fr): Promise<Screening> {
	const end = Date.now() + capped(c.until, RECORD_BUDGET_MS)
	const attempt = async (): Promise<Screening | undefined> => {
		const record = await latestAspRecord(c.botUrl)
		if (!record) return undefined
		const path = pathFor(snapshotOf(record), label)
		if (!path)
			throw new CanaryError("FAILED", "LABEL_NOT_LISTED", `the bot's record ${record.signed.record.sequence} lists no label ${label}`)
		const exit = await c.client.exitPrivatePayload({ payee: c.payee, amount: EXIT_AMOUNT, label, path })
		const payload = withOneOutputSeed(exit, tokenOf(c), seed)
		const { sim, anchor } = await simulated(h, payload)
		const fit = recordFit(record, c.aspTrust, anchor.globalVariables.timestamp)
		const atAnchor = fit === "fits" ? await c.spendIo.record((await anchor.hash()).toString() as Hex) : undefined
		if (atAnchor && provesAgainst(atAnchor, record.signed.record.root)) return { record, payload, sim, anchor }
		const why = atAnchor ? "not yet on the registry" : fit
		c.log(`waiting for an ASP record that fits: record ${record.signed.record.sequence} is ${why} at block ${anchor.getBlockNumber()}`)
		return undefined
	}
	return (await rereadUntil({
		read: attempt,
		done: (v) => v !== undefined,
		over: () => Date.now() >= end,
		pauseMs: RECORD_POLL_MS,
		errorClass: "ASP_RECORD_TIMEOUT",
		what: "no record of the bot's fit an anchor in time",
		log: c.log,
	})) as Screening
}

/**
 * A screened private exit of one unit of `held`'s label to the owner, publishing the enclave's S1 over the bot's signed
 * record. It must land within 600 s of its anchor.
 * @returns the change note, the rest of `held`
 */
export async function screenedExitWithS1(c: S1Context, h: Holder, held: Held): Promise<Held> {
	const token = tokenOf(c)
	const label = held.note.label.toBigInt()
	const { record, payload, sim, anchor } = await screening(c, h, label, Fr.random())
	const { liveness, snapshot } = verifiedAspRecord(record, c.aspTrust, anchor.globalVariables.timestamp)
	const listed = pathFor(snapshot, label)
	if (!listed) throw new CanaryError("FAILED", "LABEL_NOT_LISTED", `the verified record lists no label ${label}`)
	const spends = [await spentAt(c, h, held, anchor)]
	const exits: ExitEntry[] = [{ kind: "screened", payee: c.payee, parts: [{ label: new Fr(label), amount: EXIT_AMOUNT }] }]
	const parts = { outputs: outputsOf(sim, token), anchor, asp: { liveness, paths: new Map([[label, listed]]) }, exits }
	const request = await screenedValidityRequest(nodeOf(c), c.link, spends, { ...parts, simulated: simulatedEffectsOf(sim.publicInputs) })
	const t0 = performance.now()
	const proven = await provenAs(h, await signed(c, request, payload, anchor), (p) =>
		screenedValidityRequest(nodeOf(c), c.link, spends, { ...parts, simulated: simulatedEffectsOf(p.tx.data) }),
	)
	await burnSent(c, "screenedExit", proven, { kind: "public", amount: EXIT_AMOUNT }, t0)
	return changeOf(request, proven, "the screened exit")
}

/** The one change note `request` lists, created by `proven`. */
function changeOf(request: ValidityRequestV1, proven: ProvenTx, what: string): Held {
	const [note, ...more] = request.outputs
	if (!note || more.length) throw new CanaryError("FAILED", "CHANGE_OUTPUTS", `${what}'s request lists ${request.outputs.length} notes`)
	return { note, t0: proven.txHash }
}

/** The ragequit of all of `held` to the owner, publishing the enclave's S1. */
export async function ragequitWithS1(c: S1Context, h: Holder, held: Held): Promise<void> {
	const token = tokenOf(c)
	const { label: labelField, value: amount } = held.note
	const label = labelField.toBigInt()
	const payload = withOneOutputSeed(await c.client.ragequitPayload({ payee: c.payee, amount, label }), token, Fr.random())
	const { sim, anchor } = await simulated(h, payload)
	const spends = [await spentAt(c, h, held, anchor)]
	const exits: ExitEntry[] = [{ kind: "ragequit", payee: c.payee, parts: [{ label: labelField, amount }] }]
	const parts = { outputs: outputsOf(sim, token), exits, anchor }
	const request = await ragequitValidityRequest(nodeOf(c), c.link, spends, { ...parts, simulated: simulatedEffectsOf(sim.publicInputs) })
	if (request.outputs.some((n) => n.value !== 0n))
		throw new CanaryError("FAILED", "CHANGE_OUTPUTS", "the ragequit of the whole note leaves value behind")
	const t0 = performance.now()
	const proven = await provenAs(h, await signed(c, request, payload, anchor), (p) =>
		ragequitValidityRequest(nodeOf(c), c.link, spends, { ...parts, simulated: simulatedEffectsOf(p.tx.data) }),
	)
	await burnSent(c, "ragequit", proven, { kind: "ragequit", amount, label }, t0)
}
