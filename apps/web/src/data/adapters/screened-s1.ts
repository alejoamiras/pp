/**
 * The private send of a build whose manifest names the enclave signer; every other build bundles `screened-s1.stub.ts`,
 * and its send goes out through the token sends. Here the wallet builds the sponsored `transfer_private` under the ASP's
 * signed record, its validity request and their seal (`sealSpendRequest`). The page first takes the last record its
 * background read took (`record-feed.ts`) and checks it, so it can say why a record will not do before any wallet
 * request, and the send itself reads nothing from the bot; then, as for a ragequit, it checks the payload against
 * its intent and the anchor against its own node, has the enclave sign the request through the signer's front, checks
 * the S1 against what it asked, and sends the wallet's payload with the S1 published. Nothing before that send sends
 * anything.
 */
import { AztecAddress as SdkAddress } from "@aztec-labs/aztec.js/addresses"
import type { Fr } from "@aztec-labs/aztec.js/fields"
import { ExecutionPayload } from "@aztec-labs/aztec.js/tx"
import { withOneOutputSeed } from "@pp/bridge-core"
import { type AspRecordTrust, aspTrustOf } from "@pp/bridge-core/asp-record"
import { PolicySignerRefused } from "@pp/bridge-core/policy-signer"
import { screenedTransferCalls } from "@pp/bridge-core/transfer-payload"
import { type SpendS1Expectation, type ValidityLink, withS1 } from "@pp/bridge-core/validity-request"
import { linkHashV1 } from "@pp/bridge-spec/aztec/link"
import { type LabelPath, provesAgainst } from "@pp/label-paths"
import type { Address, Hex, PublicClient } from "viem"
import type { StackManifestJson } from "../../build/target"
import { type CapabilityTargets, registeredBy, requiredScopes } from "../capabilities"
import { assertSpendable } from "../chunks"
import { BridgeFailure, codeOf } from "../errors"
import { isAztecPoint } from "../parse"
import type { AllowListPort, AllowListView, AztecPort, CheckedRecord, IntentHooks, Sent } from "../ports"
import type { AztecAddress } from "../stack-types"
import { labelHex, shortHex } from "../../ui/format"
import { type AztecDeps, boundTo, feePayerEmpty, registerScoped, sendThroughWallet } from "./aztec"
import { asSealFailure, type EnclaveSealer, type SealerEnclave } from "./claim-s1"
import { AspRecordRefused, aged, checkRefusal, oldestRecordAgeSec, recordOutcome, unlistedBy } from "./screened-record"
import {
	AnchorStale,
	anchorHeader,
	type SealedSpend,
	type SpendAttempt,
	type SpendSeams,
	sealedSpend,
	seedKeeper,
	signedS1,
	spendUnsent,
	wireOf,
	word,
} from "./spend-s1"

/** In every build whose manifest names the enclave signer and in no other: the bundle check's positive control. */
export const SCREENED_S1_SENTINEL = "pp-screened-s1:signer-builds-only"

type Transfer = Parameters<AztecPort["transferPrivate"]>[1]
type Send = (from: AztecAddress, a: Transfer, on: IntentHooks) => Promise<Sent>

export interface ScreenedDeps {
	/** The claims' sealer, whose signer check, verdict, link and front a private send shares; none on a build without one. */
	sealer: Pick<EnclaveSealer, "enclave"> | undefined
	aztec: AztecDeps
	/** The deployment: the scopes a send needs, the payload it calls and the fee payer it reads. */
	targets: CapabilityTargets
	/** A label's note values as the connected wallet reports them when called. */
	notes: AztecPort["notesByLabel"]
	reads: Pick<PublicClient, "readContract">
	/** The registry's record at the tip, its time, and the posted list's answer for a label the signed record leaves out. */
	allowList: Pick<AllowListPort, "current" | "check" | "checkRecord">
	/** The last ASP record the page's background read took, as served; `RecordFeed.lastRead`. */
	record(): Promise<string>
}

/** The page's private send where the wallet seals it, and the drop of the output seed it keeps for a repeat. */
export interface SealedSend {
	transferPrivate: Send
	/**
	 * Drops the kept output seed, so the next send, whatever its intent, draws a new one. One under way stops with
	 * `CONTEXT_CHANGED` at its next step: before the wallet's seal, before the signing request once the seal has begun,
	 * and before the hand-off once that request has; nothing is sent and no seed is kept.
	 */
	forget(): void
}

/** Tests replace the signing request, the S1's check, its publication and the send. */
export type ScreenedSeams = SpendSeams & {
	withS1?: typeof withS1
	send?: typeof sendThroughWallet
}

/** The intent `SpendIntentV1Schema` reads: the transfer, the seed the page keeps for it, and the record as served. */
const intentOf = (from: AztecAddress, a: Transfer, seed: Fr, record: string): string =>
	JSON.stringify({
		v: 1,
		kind: "screened",
		from,
		to: a.to,
		amount: a.amount.toString(),
		label: word(a.label),
		outputSeed: seed.toString(),
		record,
	})

/**
 * A record observed at Ethereum block `signedL1Block` that leaves `label` out, said with what the posted list answers
 * for it under `view` (none without a view or an answer) and that view's block, and the label as its chip shows it,
 * since a send of several transactions names one label in each.
 */
async function unlisted(allowList: ScreenedDeps["allowList"], view: AllowListView | null, label: bigint, signedL1Block: bigint) {
	const state =
		view === null
			? null
			: await allowList.check(view, label).then(
					(c) => c.state,
					() => null,
				)
	const posted = view === null || state === null ? null : { state, l1Block: view.record.l1Block }
	return unlistedBy(signedL1Block, posted, shortHex(labelHex(label)))
}

/** As `unlisted` for the checked record, under the posted list as it reads now. */
const unlistedNow = async (allowList: ScreenedDeps["allowList"], label: bigint, record: CheckedRecord) =>
	unlisted(allowList, await allowList.current().catch(() => null), label, record.liveness.record.l1Block)

/**
 * The last record read, as served, once the page's own checks take it for `label` at the tip, off the main thread
 * in the allow list's worker, and the registry's record at that tip holds its root. An attempt dropped during the
 * wait for the record checks nothing.
 * @throws as `d.record`, the list's `checkRecord` and `recordOutcome`, a record that leaves the label out said as
 *   `unlistedBy`; AspRecordRefused `ASP_RECORD_UNFIT` for a root the registry has not posted yet or has retired
 */
async function recordFor(d: ScreenedDeps, trust: AspRecordTrust, label: bigint, attempt: SpendAttempt) {
	const text = await d.record()
	attempt.check()
	const { view, result } = await d.allowList.checkRecord({ text, trust, label })
	if (!result.ok && result.refusal === "unlisted") throw await unlisted(d.allowList, view, label, result.l1Block)
	const checked = recordOutcome(result, trust, view.nowSec)
	// The bot signs a new root before its post lands; the wallet refuses one the registry does not hold only after the
	// user's approval and a simulation.
	if (!provesAgainst(view.record, checked.liveness.record.root)) throw new AspRecordRefused("ASP_RECORD_UNFIT")
	return { text, checked }
}

/**
 * The wallet's refusal of the record in the page's words: a label left out, said with the posted list's answer; too
 * old, said with its age at the page's tip now where that tip also finds it too old, since the page's tip can trail the
 * wallet's, and as the wallet said it otherwise; any other failure as it is.
 */
async function walletRefusal(err: unknown, d: ScreenedDeps, record: CheckedRecord, trust: AspRecordTrust, label: bigint) {
	const code = codeOf(err)
	if (code === "ASP_LABEL_UNLISTED") return unlistedNow(d.allowList, label, record)
	if (code !== "ASP_RECORD_STALE") return err
	const view = await d.allowList.current().catch(() => null)
	const { signedAt } = record.liveness
	return view === null || view.nowSec < signedAt ? err : aged(signedAt, trust, view.nowSec)
}

/** The enclave's refusals of a request whose label its record leaves out. */
const LABEL_LEFT_OUT: ReadonlySet<string> = new Set(["S1_ASP_NOT_MEMBER", "S1_ASP_LABELS"])

/**
 * The enclave's refusal of the record in the page's words: a label left out, said with the posted list's answer, and
 * the others with the record's age read at the anchor it checked the record at; its other refusals as `asSealFailure`
 * names them.
 */
async function enclaveRefusal(
	err: unknown,
	d: ScreenedDeps,
	record: CheckedRecord,
	trust: AspRecordTrust,
	anchorSec: bigint,
	label: bigint,
) {
	if (!(err instanceof PolicySignerRefused) || !err.code.startsWith("S1_ASP_")) return err
	if (LABEL_LEFT_OUT.has(err.code)) return unlistedNow(d.allowList, label, record)
	return checkRefusal(err.code, record.liveness.signedAt, trust, anchorSec) ?? err
}

/**
 * The wallet's payload once it is exactly the one the page builds for the intent: the canonical SponsoredFPC's
 * `sponsor_unconditionally` and the token's `transfer_private` of the intent's transfer on the record's path, that FPC
 * as fee payer, the token's output seed carrying the intent's seed as its one capsule, and no auth witness or extra
 * hashed args.
 * @throws BridgeFailure `SPEND_MISMATCH` for any other
 */
async function intended(tx: SealedSpend["tx"], d: CapabilityTargets, a: Transfer, path: LabelPath, seed: Fr) {
	const built = new ExecutionPayload(tx.calls, tx.authWitnesses, tx.capsules, tx.extraHashedArgs, tx.feePayer)
	const to = SdkAddress.fromStringUnsafe(a.to)
	const calls = await screenedTransferCalls(d, { to, amount: a.amount, label: a.label, path })
	const expected = withOneOutputSeed(calls, SdkAddress.fromStringUnsafe(d.token), seed)
	if ((await wireOf(built)) !== (await wireOf(expected))) throw new BridgeFailure("SPEND_MISMATCH")
	return built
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
 * Steps before the record is read, none of which asks the wallet anything: the connection; a recipient the token takes;
 * the page's signer check, whose refusal no failed link read can stand in for; the link; then the connection again and
 * its grant; last, a window that leaves a record some age.
 */
async function admitted(d: ScreenedDeps, e: SealerEnclave, from: AztecAddress, a: Transfer, epoch: number) {
	boundTo(d.aztec, epoch)
	// The token refuses a recipient off the curve only inside the wallet's simulation.
	if (!isAztecPoint(a.to)) throw new BridgeFailure("RECIPIENT_INVALID")
	const tee = await e.tee()
	const link = await e.link()
	const held = boundTo(d.aztec, epoch)
	if (!held.grant.accounts.includes(from)) throw new BridgeFailure("RECIPIENT_NOT_IN_WALLET")
	if (!requiredScopes("transferPrivate", d.targets).every((k) => held.grant.scopes.has(k))) throw new BridgeFailure("NOT_GRANTED")
	const trust = aspTrustOf(link)
	oldestRecordAgeSec(trust)
	return { tee, link, trust }
}

/** The first steps that ask the wallet, once the page took the record: the connection, its registrations and the fee payer's balance. */
async function registered(d: ScreenedDeps, epoch: number) {
	await registerScoped(d.aztec, boundTo(d.aztec, epoch), registeredBy("transferPrivate"))
	if (await feePayerEmpty(d.aztec.node, SdkAddress.fromStringUnsafe(d.targets.sponsoredFpc))) throw new BridgeFailure("SPONSOR_EMPTY")
}

/**
 * The page's private send through the wallet's seal and the enclave signer. A repeat of the same transfer from the same
 * account, through the same connection, keeps its output seed until a send of it is handed to the wallet, so the wallet
 * answers it from the spend it kept for the same record; a stale anchor draws a new one.
 * @throws before the handoff, BridgeFailure: `RECIPIENT_INVALID`; a `ClaimS1Code` from the signer check or signing step;
 *   `CONTEXT_CHANGED`, `RECIPIENT_NOT_IN_WALLET`, `NOT_GRANTED` or `SPONSOR_EMPTY`; an `AspRecordCode` for a record the
 *   page, the wallet or the enclave refuses, or the list's own failure reading the tip; `OVER_NOTE_CAP` when one
 *   transaction cannot spend the amount from the label's notes read after the record; a `SpendCode` from the wallet's
 *   seal; `SPEND_MISMATCH` for a payload other than the intent's; `RPC_INCONSISTENT` for an anchor the page's node does
 *   not hold; any other as `asSealFailure`. Past it, as `sendThroughWallet`, with `NothingSent` over the wallet's send
 *   refusals (`spendUnsent`)
 */
export function screenedS1(d: ScreenedDeps & { sealer: Pick<EnclaveSealer, "enclave"> }, o: ScreenedSeams = {}): SealedSend {
	const { enclave } = d.sealer
	const seeds = seedKeeper()
	const token = SdkAddress.fromStringUnsafe(d.targets.token)

	async function prepared(from: AztecAddress, a: Transfer, epoch: number, attempt: SpendAttempt): Promise<ExecutionPayload> {
		const { tee, link, trust } = await admitted(d, enclave, from, a, epoch)
		// A drop while the record was read outranks the record's refusal, which would explain a send already dropped.
		const { text, checked } = await recordFor(d, trust, a.label, attempt).catch((err: unknown) => {
			attempt.check()
			throw err
		})
		// The record's read can be long: an intent dropped meanwhile asks the wallet nothing, its registrations included,
		// and one dropped during them is not asked for its notes.
		attempt.check()
		await registered(d, epoch)
		attempt.check()
		// Read after the record's wait, so notes spent meanwhile (from another tab) refuse here, not in the wallet.
		assertSpendable(await d.notes(from, a.label), a.amount)
		// No await between this and the wallet's seal, so an attempt `forget` ended meanwhile asks the wallet nothing.
		const seed = attempt.seed()
		const sealed = await sealedSpend(d.aztec, epoch, intentOf(from, a, seed, text), tee, attempt).catch(async (err: unknown) =>
			Promise.reject(await walletRefusal(err, d, checked, trust, a.label)),
		)
		const built = await intended(sealed.tx, d.targets, a, checked.path, seed)
		const header = await anchorHeader(enclave.node, sealed.anchor).catch((err: unknown) => {
			if (err instanceof AnchorStale) attempt.drop()
			throw err
		})
		const anchorSec = header.globalVariables.timestamp
		const s1 = await signedS1(enclave, sealed, link, expectation(link, tee, sealed.anchor.hash), d.reads, attempt, o).catch(
			async (err: unknown) => Promise.reject(await enclaveRefusal(err, d, checked, trust, anchorSec, a.label)),
		)
		boundTo(d.aztec, epoch)
		return (o.withS1 ?? withS1)(built, token, s1, header)
	}

	const transferPrivate: Send = async (from, a, on) => {
		const attempt = seeds.attempt([on.epoch, from, a.to, a.label, a.amount].join(":"), on.live)
		const payload = await prepared(from, a, on.epoch, attempt).catch((err: unknown) => Promise.reject(asSealFailure(err)))
		return (o.send ?? sendThroughWallet)(d.aztec, {
			epoch: on.epoch,
			from,
			payload,
			contracts: registeredBy("transferPrivate"),
			handoff() {
				// Before the page's own hook, so an attempt dropped after its signing request reads as nothing sent.
				attempt.check()
				on.handoff()
				attempt.drop()
			},
			sent: () => on.sent?.(),
			unsent: spendUnsent,
		})
	}
	return { transferPrivate, forget: () => seeds.clear() }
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
