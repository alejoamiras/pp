/**
 * The private send of a build whose manifest names the enclave signer; every other build bundles `screened-s1.stub.ts`,
 * and its send goes out through the token sends. Here the wallet builds the sponsored transfer under the ASP's signed
 * record, its validity request and their seal (`sealSpendRequest`). The page first takes the last record its
 * background read took (`record-feed.ts`) and checks it, so it can say why a record will not do before any wallet
 * request, and the send itself reads nothing from the bot; then, as for a ragequit, it checks the payload against
 * its intent and the anchor against its own node, and sends it with the enclave's S1 (`sendSealed`). Nothing before
 * that send sends anything.
 */
import { AztecAddress as SdkAddress } from "@aztec-labs/aztec.js/addresses"
import type { Fr } from "@aztec-labs/aztec.js/fields"
import { ascendingParts, type ScreenedIntent } from "@pp/bridge-core/transfer-payload"
import type { SpendS1Expectation, ValidityLink } from "@pp/bridge-core/validity-request"
import { SpendIntentV1Schema } from "@pp/bridge-core/wallet-schema"
import { linkHashV1 } from "@pp/bridge-spec/aztec/link"
import type { Address, Hex } from "viem"
import type { StackManifestJson } from "../../build/target"
import { type AztecAction, registeredBy } from "../capabilities"
import { assertOneTx, assertSpendable } from "../chunks"
import { BridgeFailure } from "../errors"
import { isAztecPoint } from "../parse"
import type { AztecPort, IntentHooks, Sent } from "../ports"
import { checkedBatch, MAX_SEALED_LABELS } from "../send-plan"
import type { AztecAddress } from "../stack-types"
import { asSealFailure, type EnclaveSealer } from "./claim-s1"
import { admitted, enclaveRefusal, intended, recordFor, registered, type ScreenedDeps, walletRefusal } from "./screened-steps"
import {
	AnchorStale,
	anchorHeader,
	cappedAs,
	type SealedReady,
	type SendSeams,
	type SpendAttempt,
	sealedSpend,
	seedKeeper,
	sendSealed,
	word,
} from "./spend-s1"

export type { ScreenedDeps } from "./screened-steps"

/** In every build whose manifest names the enclave signer and in no other: the bundle check's positive control. */
export const SCREENED_S1_SENTINEL = "pp-screened-s1:signer-builds-only"

type Transfer = Parameters<AztecPort["transferPrivate"]>[1]
type Batch = Parameters<AztecPort["transferBatch"]>[1]
type Send = (from: AztecAddress, a: Transfer, on: IntentHooks) => Promise<Sent>
type BatchSend = (from: AztecAddress, a: Batch, on: IntentHooks) => Promise<Sent>

/** The page's private send where the wallet seals it, and the drop of the output seed it keeps for a repeat. */
export interface SealedSend {
	transferPrivate: Send
	/**
	 * As `transferPrivate`, from 2 to `MAX_SEND_LABELS` labels in one `transfer_private_labels`, the parts in ascending
	 * label order whatever order the rows came in; one row goes as `transferPrivate`. From each label's notes read after
	 * the record, `OVER_NOTE_CAP` when a label cannot pay its part, then `OVER_TX_LIMIT` when the parts break the
	 * nullifier rule (`fitsOneTx`).
	 */
	transferBatch: BatchSend
	/**
	 * Drops the kept output seed, so the next send, whatever its intent, draws a new one. One under way stops with
	 * `CONTEXT_CHANGED` at its next step: before the wallet's seal, before the signing request once the seal has begun,
	 * and before the hand-off once that request has, a seal or signing request that fails meanwhile included; nothing is
	 * sent and no seed is kept.
	 */
	forget(): void
}

/** Tests replace the signing request, the S1's check, its publication and the send. */
export type ScreenedSeams = SendSeams

/** One transaction of a private send: `parts`, in ascending label order, each its label's amount, all to `to`. */
type Ask = { to: AztecAddress; parts: readonly { label: bigint; amount: bigint }[] }

/** The action whose scopes and registrations `ask` needs: one label's `transfer_private`, or several labels'. */
const actionOf = (ask: Ask): AztecAction => (ask.parts.length === 1 ? "transferPrivate" : "transferLabels")

/** The intent's key for its kept seed: the connection, the account, the recipient and every ordered part. */
const keyOf = (epoch: number, from: AztecAddress, ask: Ask): string =>
	[epoch, from, ask.to, ...ask.parts.flatMap((p) => [p.label, p.amount])].join(":")

const labelsOf = (ask: Ask): bigint[] => ask.parts.map((p) => p.label)

/**
 * The intent `SpendIntentV1Schema` reads, with the seed the page keeps for it and the record as served: `screened` for
 * one part, `screened-labels` for several.
 */
function intentOf(from: AztecAddress, ask: Ask, seed: Fr, record: string): string {
	const [one, ...more] = ask.parts
	const head = { v: 1, from, to: ask.to }
	const tail = { outputSeed: seed.toString(), record }
	if (one !== undefined && more.length === 0)
		return JSON.stringify({ ...head, kind: "screened", amount: one.amount.toString(), label: word(one.label), ...tail })
	const parts = ask.parts.map((p) => ({ label: word(p.label), amount: p.amount.toString() }))
	return JSON.stringify({ ...head, kind: "screened-labels", parts, ...tail })
}

/** What the page asks of the S1: the enclave it sealed to, the link and the wallet's anchor; a transfer makes no exit. */
const expectation = (link: ValidityLink, tee: Address, anchorHash: Hex): SpendS1Expectation => ({
	kind: "screened",
	tee,
	linkHash: linkHashV1(link.core),
	anchorHash,
	exitMessageHashes: [],
})

/**
 * The page's private send through the wallet's seal and the enclave signer. A repeat of the same transfer from the same
 * account, through the same connection, keeps its output seed until a send of it is handed to the wallet, so the wallet
 * answers it from the spend it kept for the same record; a stale anchor draws a new one.
 * @throws before the handoff, BridgeFailure: `RECIPIENT_INVALID`; a `ClaimS1Code` from the signer check or signing step,
 *   the enclave's limit for these notes as `SEND_CAP_REACHED`;
 *   `CONTEXT_CHANGED`, `RECIPIENT_NOT_IN_WALLET`, `NOT_GRANTED` or `SPONSOR_EMPTY`; an `AspRecordCode` for a record the
 *   page, the wallet or the enclave refuses, or the list's own failure reading the tip; `OVER_NOTE_CAP` when one
 *   transaction cannot spend the amount from the label's notes read after the record; a `SpendCode` from the wallet's
 *   seal; `SPEND_MISMATCH` for a payload other than the intent's; `RPC_INCONSISTENT` for an anchor the page's node does
 *   not hold; any other as `asSealFailure`. Past it, as `sendSealed`
 */
export function screenedS1(d: ScreenedDeps & { sealer: Pick<EnclaveSealer, "enclave"> }, o: ScreenedSeams = {}): SealedSend {
	const { enclave } = d.sealer
	const seeds = seedKeeper()
	const token = SdkAddress.fromStringUnsafe(d.targets.token)

	async function prepared(from: AztecAddress, ask: Ask, epoch: number, attempt: SpendAttempt) {
		// The token refuses a recipient off the curve only inside the wallet's simulation.
		const recipient = () => {
			if (!isAztecPoint(ask.to)) throw new BridgeFailure("RECIPIENT_INVALID")
		}
		const action = actionOf(ask)
		const { tee, link, trust } = await admitted(d, enclave, from, epoch, action, recipient)
		const labels = labelsOf(ask)
		// A drop while the record was read outranks the record's refusal, which would explain a send already dropped.
		const { text, checked } = await recordFor(d, trust, labels, attempt).catch((err: unknown) => {
			attempt.check()
			throw err
		})
		// The record's read can be long: an intent dropped meanwhile asks the wallet nothing, its registrations included,
		// and one dropped during them is not asked for its notes.
		attempt.check()
		await registered(d, epoch, action)
		attempt.check()
		// Read after the record's wait, so notes spent meanwhile (from another tab) refuse here, not in the wallet.
		await spendable(from, ask, attempt)
		// No await between this and the wallet's seal, so an attempt `forget` ended meanwhile asks the wallet nothing.
		const seed = attempt.seed()
		const json = intentOf(from, ask, seed, text)
		const sealed = await sealedSpend(d.aztec, epoch, json, tee, attempt).catch(async (err: unknown) =>
			Promise.reject(await walletRefusal(err, d, checked, trust, labels)),
		)
		// The same JSON the wallet parsed, so the page builds its payload from what the wallet read.
		const intent = SpendIntentV1Schema.parse(JSON.parse(json)) as ScreenedIntent
		const built = await intended(sealed.tx, d.targets, intent, checked, seed)
		const header = await anchorHeader(enclave.node, sealed.anchor).catch((err: unknown) => {
			if (err instanceof AnchorStale) attempt.drop()
			throw err
		})
		const anchorSec = header.globalVariables.timestamp
		const ready: SealedReady = { sealed, built, header, link, expect: expectation(link, tee, sealed.anchor.hash) }
		const refused = (err: unknown) => asSealFailure(cappedAs(enclaveRefusal(err, checked, trust, anchorSec), "SEND_CAP_REACHED"))
		return { ready, refused }
	}

	/**
	 * One label's notes as one spend pays its part, or several labels' as one transaction pays theirs; an attempt dropped
	 * meanwhile reads no further label.
	 */
	async function spendable(from: AztecAddress, ask: Ask, attempt: SpendAttempt): Promise<void> {
		const [one, ...more] = ask.parts
		if (one !== undefined && more.length === 0) return assertSpendable(await d.notes(from, one.label), one.amount)
		const parts = []
		for (const p of ask.parts) {
			attempt.check()
			parts.push({ notes: await d.notes(from, p.label), amount: p.amount })
		}
		assertOneTx(parts)
	}

	async function send(from: AztecAddress, ask: Ask, on: IntentHooks): Promise<Sent> {
		const attempt = seeds.attempt(keyOf(on.epoch, from, ask), on.live)
		const { ready, refused } = await prepared(from, ask, on.epoch, attempt).catch((err: unknown) => Promise.reject(asSealFailure(err)))
		const to = { epoch: on.epoch, from, contracts: registeredBy(actionOf(ask)), token, on, refused }
		return sendSealed(d, enclave, ready, to, attempt, o)
	}

	const transferPrivate: Send = (from, a, on) => send(from, { to: a.to, parts: [{ label: a.label, amount: a.amount }] }, on)
	// Checked here too, so a caller past the port's own check sends no empty, repeated or oversized list to the seal.
	const transferBatch: BatchSend = async (from, a, on) =>
		send(from, { to: a.to, parts: ascendingParts(checkedBatch(a.sends, MAX_SEALED_LABELS)) }, on)
	return { transferPrivate, transferBatch, forget: () => seeds.clear() }
}

/**
 * The page's private send for the build's manifest as its target carries it; `undefined` when it names no signer, where
 * the token sends send it.
 * @throws Error when the manifest names a signer and the build bundled no claims sealer
 */
export function screenedS1For(json: StackManifestJson, d: ScreenedDeps, o?: ScreenedSeams): SealedSend | undefined {
	if (!json.bridge.signer) return undefined
	const { sealer } = d
	if (sealer === undefined) throw new Error(`${SCREENED_S1_SENTINEL}: the manifest names a signer and the build bundled no claims sealer`)
	return screenedS1({ ...d, sealer }, o)
}
