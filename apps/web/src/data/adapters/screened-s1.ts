import type { Fr } from "@aztec-labs/aztec.js/fields"
import { ascendingParts } from "@pp/bridge-core/transfer-payload"
import type { StackManifestJson } from "../../build/target"
import type { AztecAction } from "../capabilities"
import { assertOneTx, assertSpendable } from "../chunks"
import { BridgeFailure } from "../errors"
import { isAztecPoint } from "../parse"
import type { AztecPort, IntentHooks, Sent } from "../ports"
import { checkedBatch, MAX_SEALED_LABELS } from "../send-plan"
import type { AztecAddress } from "../stack-types"
import type { EnclaveSealer } from "./claim-s1"
import { type ScreenedDeps, sealedScreened } from "./screened-steps"
import { type SendSeams, type SpendAttempt, seedKeeper, word } from "./spend-s1"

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
	const seeds = seedKeeper()

	/** One label's notes as one spend pays its part, or several labels' as one transaction pays theirs. */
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

	const send = (from: AztecAddress, ask: Ask, on: IntentHooks): Promise<Sent> =>
		sealedScreened(
			d,
			from,
			{
				action: actionOf(ask),
				labels: ask.parts.map((p) => p.label),
				// The token refuses a recipient off the curve only inside the wallet's simulation.
				first: () => {
					if (!isAztecPoint(ask.to)) throw new BridgeFailure("RECIPIENT_INVALID")
				},
				spendable: (attempt) => spendable(from, ask, attempt),
				intent: (seed, record) => intentOf(from, ask, seed, record),
				// A transfer makes no exit.
				exits: () => [],
				cap: "SEND_CAP_REACHED",
			},
			on,
			seeds.attempt(keyOf(on.epoch, from, ask), on.live),
			o,
		)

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
