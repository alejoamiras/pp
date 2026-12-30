/**
 * The private withdrawal of a build whose manifest names the enclave signer; every other build bundles
 * `screened-exit-s1.stub.ts`, and its withdrawal goes out through the exits. Here the wallet builds the sponsored
 * `exit_private` of one label, or `exit_private_pair` of two, under the ASP's signed record, its validity request and
 * their seal (`sealSpendRequest`). As for the private send (`screened-s1.ts`), the page takes and checks the last record
 * its background read took, checks the payload against its intent and the anchor against its own node, and sends it
 * with the enclave's S1 (`sendSealed`), which must name the exit's one message. Nothing before that send sends anything.
 */
import type { Fr } from "@aztec-labs/aztec.js/fields"
import { ascendingParts } from "@pp/bridge-core/transfer-payload"
import type { ValidityLink } from "@pp/bridge-core/validity-request"
import { exitContentV1 } from "@pp/bridge-spec"
import { l2ToL1MessageHash } from "@pp/bridge-spec/cosign"
import type { Address, Hex } from "viem"
import type { StackManifestJson } from "../../build/target"
import type { AztecAction } from "../capabilities"
import { assertSpendable } from "../chunks"
import { BridgeFailure } from "../errors"
import { parsePayee } from "../parse"
import type { AztecPort, IntentHooks, Sent } from "../ports"
import { checkedBatch, type LabelSend, MAX_SEALED_EXIT_LABELS } from "../send-plan"
import type { AztecAddress } from "../stack-types"
import type { EnclaveSealer } from "./claim-s1"
import { type ScreenedDeps, sealedScreened } from "./screened-steps"
import { type SendSeams, type SpendAttempt, seedKeeper, word } from "./spend-s1"

/** In every build whose manifest names the enclave signer and in no other: the bundle check's positive control. */
export const SCREENED_EXIT_S1_SENTINEL = "pp-screened-exit-s1:signer-builds-only"

type Single = Parameters<AztecPort["exitPrivate"]>[1]
type Batch = Parameters<AztecPort["exitPrivateBatch"]>[1]
type Exit = (from: AztecAddress, a: Single, on: IntentHooks) => Promise<Sent>
type BatchExit = (from: AztecAddress, a: Batch, on: IntentHooks) => Promise<Sent>

/** The page's private withdrawal where the wallet seals it, and the drop of the output seed it keeps for a repeat. */
export interface SealedExit {
	exitPrivate: Exit
	/**
	 * As `exitPrivate`, from one label or two in one `exit_private_pair`, the parts in ascending label order whatever
	 * order the rows came in: one ticket for their total, to the one payee.
	 * @throws before anything is read, RangeError as `checkedBatch` with `MAX_SEALED_EXIT_LABELS`, or for parts that
	 *   total 2^128 or more, which the pair call cannot sum
	 */
	exitPrivateBatch: BatchExit
	/** As `SealedSend.forget`: drops the kept output seed, and an exit under way stops with `CONTEXT_CHANGED`. */
	forget(): void
}

/** One transaction's exit: `parts`, in ascending label order, each its label's amount, their total to `payee`. */
type Ask = { payee: Address; parts: readonly LabelSend[] }

const actionOf = (ask: Ask): AztecAction => (ask.parts.length === 1 ? "exitPrivate" : "exitPrivatePair")

const totalOf = (ask: Ask): bigint => ask.parts.reduce((sum, p) => sum + p.amount, 0n)

/** The intent's key for its kept seed: the connection, the account, the payee (checksummed, `first`) and every ordered part. */
const keyOf = (epoch: number, from: AztecAddress, ask: Ask): string =>
	[epoch, from, ask.payee, ...ask.parts.flatMap((p) => [p.label, p.amount])].join(":")

/** The `screened-exit` intent `SpendIntentV1Schema` reads, with the seed the page keeps for it and the record as served. */
const intentOf = (from: AztecAddress, ask: Ask, seed: Fr, record: string): string =>
	JSON.stringify({
		v: 1,
		kind: "screened-exit",
		from,
		payee: ask.payee,
		parts: ask.parts.map((p) => ({ label: word(p.label), amount: p.amount.toString() })),
		outputSeed: seed.toString(),
		record,
	})

/** The exit's one message under `link`: its parts' total to the payee, as the hub sends it to the portal. */
function exitMessage(link: ValidityLink, ask: Ask): Hex {
	const { hub, rollupVersion, portal, chainId } = link.core
	return l2ToL1MessageHash({ hub, rollupVersion, portal, chainId, content: exitContentV1({ payee: ask.payee, amount: totalOf(ask) }) })
}

/**
 * The page's private withdrawal through the wallet's seal and the enclave signer. A repeat of the same exit from the same
 * account, through the same connection, keeps its output seed until a send of it is handed to the wallet, as for the
 * private send; a stale anchor draws a new one.
 * @throws before the handoff, BridgeFailure: `PAYEE_INVALID` for a payee no exit can pay; then as the private send
 *   (`screenedS1`), with `OVER_NOTE_CAP` when a label's notes read after the record cannot pay its part, the enclave's
 *   limit for these notes as `EXIT_CAP_REACHED`, and `SIGNER_REFUSED` for an S1 that names another exit or none
 *   (`publishedSpendS1`). Past it, as `sendSealed`
 */
export function screenedExitS1(d: ScreenedDeps & { sealer: Pick<EnclaveSealer, "enclave"> }, o: SendSeams = {}): SealedExit {
	const seeds = seedKeeper()

	/** Each label's notes as its part of the call spends them: at most its 8 largest, change kept. */
	async function spendable(from: AztecAddress, ask: Ask, attempt: SpendAttempt): Promise<void> {
		for (const p of ask.parts) {
			attempt.check()
			assertSpendable(await d.notes(from, p.label), p.amount)
		}
	}

	const exit = (from: AztecAddress, ask: Ask, on: IntentHooks): Promise<Sent> =>
		sealedScreened(
			d,
			from,
			{
				action: actionOf(ask),
				labels: ask.parts.map((p) => p.label),
				// The hub refuses a zero payee and the portal only inside the wallet's simulation. The payee must be the
				// parsed address itself: the seed's key and the wallet's intent carry it as given.
				first: () => {
					const parsed = parsePayee(ask.payee, d.targets.portal)
					if (!parsed.ok || parsed.payee !== ask.payee) throw new BridgeFailure("PAYEE_INVALID")
				},
				spendable: (attempt) => spendable(from, ask, attempt),
				intent: (seed, record) => intentOf(from, ask, seed, record),
				exits: (link) => [exitMessage(link, ask)],
				cap: "EXIT_CAP_REACHED",
			},
			on,
			seeds.attempt(keyOf(on.epoch, from, ask), on.live),
			o,
		)

	const exitPrivate: Exit = (from, a, on) => exit(from, { payee: a.payee, parts: [{ label: a.label, amount: a.amount }] }, on)
	const exitPrivateBatch: BatchExit = async (from, a, on) => {
		const parts = ascendingParts(checkedBatch(a.sends, MAX_SEALED_EXIT_LABELS))
		const ask = { payee: a.payee, parts }
		if (totalOf(ask) >= 1n << 128n) throw new RangeError("a sealed exit's parts total less than 2^128")
		return exit(from, ask, on)
	}
	return { exitPrivate, exitPrivateBatch, forget: () => seeds.clear() }
}

/**
 * The page's private withdrawal for the build's manifest as its target carries it; `undefined` when it names no signer,
 * where the exits send it.
 * @throws Error when the manifest names a signer and the build bundled no claims sealer
 */
export function screenedExitS1For(json: StackManifestJson, d: ScreenedDeps, o?: SendSeams): SealedExit | undefined {
	if (!json.bridge.signer) return undefined
	const { sealer } = d
	if (sealer === undefined)
		throw new Error(`${SCREENED_EXIT_S1_SENTINEL}: the manifest names a signer and the build bundled no claims sealer`)
	return screenedExitS1({ ...d, sealer }, o)
}
