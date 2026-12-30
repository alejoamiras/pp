/**
 * What every screened spend the wallet seals goes through on the page, a send or a withdrawal, from one label or several:
 * the connection, the signer check, the link and the grant; the ASP record the page's background read took, checked for
 * each label; the registrations and the fee payer; the wallet's payload held to the intent; the wallet's and the
 * enclave's refusals of the record in the page's words; and the order of all of it (`sealedScreened`). Only the modules
 * of a build whose manifest names the enclave signer import it.
 */
import { AztecAddress as SdkAddress } from "@aztec-labs/aztec.js/addresses"
import type { Fr } from "@aztec-labs/aztec.js/fields"
import { ExecutionPayload } from "@aztec-labs/aztec.js/tx"
import { withOneOutputSeed } from "@pp/bridge-core"
import { type AspRecordTrust, aspTrustOf } from "@pp/bridge-core/asp-record"
import { PolicySignerRefused } from "@pp/bridge-core/policy-signer"
import { type ScreenedIntent, screenedSpendCalls } from "@pp/bridge-core/transfer-payload"
import type { SpendS1Expectation, ValidityLink } from "@pp/bridge-core/validity-request"
import { SpendIntentV1Schema } from "@pp/bridge-core/wallet-schema"
import { linkHashV1 } from "@pp/bridge-spec/aztec/link"
import { provesAgainst } from "@pp/label-paths"
import type { Address, Hex, PublicClient } from "viem"
import { type AztecAction, type CapabilityTargets, registeredBy, requiredScopes } from "../capabilities"
import { BridgeFailure, codeOf } from "../errors"
import type { AllowListPort, AllowListView, AztecPort, CheckedRecord, Deployment, IntentHooks, Sent } from "../ports"
import type { AztecAddress } from "../stack-types"
import { labelHex, shortHex } from "../../ui/format"
import { type AztecDeps, boundTo, feePayerEmpty, registerScoped } from "./aztec"
import { asSealFailure, type EnclaveSealer, type SealerEnclave } from "./claim-s1"
import { AspRecordRefused, aged, checkRefusal, oldestRecordAgeSec, recordOutcome, unlistedBy } from "./screened-record"
import {
	AnchorStale,
	anchorHeader,
	type CapCode,
	cappedAs,
	type SealedReady,
	type SealedSpend,
	type SendSeams,
	type SpendAttempt,
	sealedSpend,
	sendSealed,
	wireOf,
} from "./spend-s1"

export interface ScreenedDeps {
	/** The claims' sealer, whose signer check, verdict, link and front a screened spend shares; none on a build without one. */
	sealer: Pick<EnclaveSealer, "enclave"> | undefined
	aztec: AztecDeps
	/** The deployment: the scopes a spend needs, the payload it calls and the fee payer it reads. */
	targets: CapabilityTargets & Pick<Deployment, "portal">
	/** A label's note values as the connected wallet reports them when called. */
	notes: AztecPort["notesByLabel"]
	reads: Pick<PublicClient, "readContract">
	/** The registry's record at the tip, its time, and the posted list's answer for a label the signed record leaves out. */
	allowList: Pick<AllowListPort, "current" | "check" | "checkRecord">
	/** The last ASP record the page's background read took, as served; `RecordFeed.lastRead`. */
	record(): Promise<string>
}

/** The record as served, which the intent carries, and the page's check of it with each label's path. */
export type ScreenedRecord = { text: string; checked: CheckedRecord }

/**
 * Steps before the record is read, none of which asks the wallet anything: the connection; `first`, the spend's own
 * checks; the page's signer check, whose refusal no failed link read can stand in for; the link; then the connection
 * again and its grant for `action`; last, a window that leaves a record some age.
 */
export async function admitted(
	d: ScreenedDeps,
	e: SealerEnclave,
	from: AztecAddress,
	epoch: number,
	action: AztecAction,
	first: () => void = () => {},
) {
	boundTo(d.aztec, epoch)
	first()
	const tee = await e.tee()
	const link = await e.link()
	const held = boundTo(d.aztec, epoch)
	if (!held.grant.accounts.includes(from)) throw new BridgeFailure("RECIPIENT_NOT_IN_WALLET")
	if (!requiredScopes(action, d.targets).every((k) => held.grant.scopes.has(k))) throw new BridgeFailure("NOT_GRANTED")
	const trust = aspTrustOf(link)
	oldestRecordAgeSec(trust)
	return { tee, link, trust }
}

/** The first steps that ask the wallet, once the page took the record: the connection, its registrations and the fee payer's balance. */
export async function registered(d: ScreenedDeps, epoch: number, action: AztecAction) {
	await registerScoped(d.aztec, boundTo(d.aztec, epoch), registeredBy(action))
	if (await feePayerEmpty(d.aztec.node, SdkAddress.fromStringUnsafe(d.targets.sponsoredFpc))) throw new BridgeFailure("SPONSOR_EMPTY")
}

/**
 * A record observed at Ethereum block `signedL1Block` that leaves `label` out, said with what the posted list answers
 * for it under `view` (none without a view or an answer) and that view's block, and the label as its chip shows it,
 * since a spend of several labels, or a send of several transactions, names the one that failed.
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

/**
 * The last record read, as served, once the page's own checks take it for every one of `labels` at the tip, off the
 * main thread in the allow list's worker, and the registry's record at that tip holds its root. An attempt dropped
 * during the wait for the record checks nothing.
 * @throws as `d.record`, the list's `checkRecord` and `recordOutcome`, the first label the record leaves out said as
 *   `unlistedBy`; AspRecordRefused `ASP_RECORD_UNFIT` for a root the registry has not posted yet or has retired
 */
export async function recordFor(
	d: ScreenedDeps,
	trust: AspRecordTrust,
	labels: readonly bigint[],
	attempt: SpendAttempt,
): Promise<ScreenedRecord> {
	const text = await d.record()
	attempt.check()
	const { view, result } = await d.allowList.checkRecord({ text, trust, labels })
	if (!result.ok && result.refusal === "unlisted") throw await unlisted(d.allowList, view, result.label, result.l1Block)
	const checked = recordOutcome(result, trust, view.nowSec)
	// The bot signs a new root before its post lands; the wallet refuses one the registry does not hold only after the
	// user's approval and a simulation.
	if (!provesAgainst(view.record, checked.liveness.record.root)) throw new AspRecordRefused("ASP_RECORD_UNFIT")
	return { text, checked }
}

/**
 * The wallet's refusal of the record in the page's words: a label left out as `WALLET_LABEL_REFUSED`, since the page's
 * own check found every label's path in the same record text, so no posted list explains it, with the label when the
 * spend has only one (the wallet names none); too old, said with its age at the page's tip now where that tip also
 * finds it too old, since the page's tip can trail the wallet's, and as the wallet said it otherwise; any other failure
 * as it is.
 */
export async function walletRefusal(
	err: unknown,
	d: ScreenedDeps,
	record: CheckedRecord,
	trust: AspRecordTrust,
	labels: readonly bigint[],
) {
	const code = codeOf(err)
	if (code === "ASP_LABEL_UNLISTED") {
		const [only, ...more] = labels
		const facts = only !== undefined && more.length === 0 ? { label: shortHex(labelHex(only)) } : undefined
		return new AspRecordRefused("WALLET_LABEL_REFUSED", facts)
	}
	if (code !== "ASP_RECORD_STALE") return err
	const view = await d.allowList.current().catch(() => null)
	const { signedAt } = record.liveness
	return view === null || view.nowSec < signedAt ? err : aged(signedAt, trust, view.nowSec)
}

/**
 * The enclave's refusal of the record in the page's words, with the record's age read at the anchor it checked the
 * record at; its other refusals as they are. Its label refusals (`S1_ASP_NOT_MEMBER`, `S1_ASP_LABELS`) stay the
 * signer's: the page's own check found each label's path in this record, so no posted list explains them.
 */
export function enclaveRefusal(err: unknown, record: CheckedRecord, trust: AspRecordTrust, anchorSec: bigint): unknown {
	if (!(err instanceof PolicySignerRefused) || !err.code.startsWith("S1_ASP_")) return err
	return checkRefusal(err.code, record.liveness.signedAt, trust, anchorSec) ?? err
}

/**
 * The wallet's payload once it is exactly the one the page builds for `intent` (`screenedSpendCalls`, the wallet's own
 * builder): the canonical SponsoredFPC's `sponsor_unconditionally` and the intent's call along each label's path in
 * `record`, that FPC as fee payer, the token's output seed carrying `seed` as its one capsule, and no auth witness or
 * extra hashed args.
 * @throws BridgeFailure `SPEND_MISMATCH` for any other
 */
export async function intended(
	tx: SealedSpend["tx"],
	d: ScreenedDeps["targets"],
	intent: ScreenedIntent,
	record: CheckedRecord,
	seed: Fr,
): Promise<ExecutionPayload> {
	const built = new ExecutionPayload(tx.calls, tx.authWitnesses, tx.capsules, tx.extraHashedArgs, tx.feePayer)
	const calls = await screenedSpendCalls(d, intent, record.paths)
	const expected = withOneOutputSeed(calls, SdkAddress.fromStringUnsafe(d.token), seed)
	if ((await wireOf(built)) !== (await wireOf(expected))) throw new BridgeFailure("SPEND_MISMATCH")
	return built
}

/** What one kind of screened spend brings to the steps every screened spend shares (`sealedScreened`). */
export type ScreenedAsk = {
	/** The action whose scopes and registrations the spend needs. */
	action: AztecAction
	/** The labels it spends, each checked in the record. */
	labels: readonly bigint[]
	/** Its own checks, before anything is read. */
	first(): void
	/**
	 * Its labels' notes, read after the record's wait, as its call spends them, so notes spent meanwhile (from another
	 * tab) refuse here, not in the wallet; `attempt` is checked before each label's read.
	 */
	spendable(attempt: SpendAttempt): Promise<void>
	/** The intent `SpendIntentV1Schema` reads, with the kept seed and the record as served. */
	intent(seed: Fr, record: string): string
	/** The exit messages its S1 must name, under `link`. */
	exits(link: ValidityLink): Hex[]
	/** What the enclave's limit for these notes reads as. */
	cap: CapCode
}

/**
 * A screened spend through the wallet's seal and the enclave signer, while `attempt` is live: admission, the record for
 * every label, the registrations, the notes, the wallet's seal of the intent, its payload held to that intent, the
 * anchor, then `sendSealed` with the S1 held to the enclave, the link, the anchor and the spend's exit messages.
 * @throws before the handoff, as `admitted`, `recordFor`, `registered`, `ask.spendable`, the wallet's seal (through
 *   `walletRefusal`), `intended` and `anchorHeader`, and the enclave's refusals (through `enclaveRefusal`), its limit for
 *   these notes as `ask.cap`, any as `asSealFailure`; past it, as `sendSealed`
 */
export async function sealedScreened(
	d: ScreenedDeps & { sealer: Pick<EnclaveSealer, "enclave"> },
	from: AztecAddress,
	ask: ScreenedAsk,
	on: IntentHooks,
	attempt: SpendAttempt,
	o: SendSeams,
): Promise<Sent> {
	const { enclave } = d.sealer
	const { ready, refused } = await prepared(d, enclave, from, ask, on.epoch, attempt).catch((err: unknown) =>
		Promise.reject(asSealFailure(err)),
	)
	const token = SdkAddress.fromStringUnsafe(d.targets.token)
	const to = { epoch: on.epoch, from, contracts: registeredBy(ask.action), token, on, refused }
	return sendSealed(d, enclave, ready, to, attempt, o)
}

/** `sealedScreened`'s steps up to the enclave's answer, and how a failure from then on reads. */
async function prepared(
	d: ScreenedDeps,
	enclave: SealerEnclave,
	from: AztecAddress,
	ask: ScreenedAsk,
	epoch: number,
	attempt: SpendAttempt,
) {
	const { tee, link, trust } = await admitted(d, enclave, from, epoch, ask.action, ask.first)
	// A drop while the record was read outranks the record's refusal, which would explain a spend already dropped.
	const { text, checked } = await recordFor(d, trust, ask.labels, attempt).catch((err: unknown) => {
		attempt.check()
		throw err
	})
	// The record's read can be long: an intent dropped meanwhile asks the wallet nothing, its registrations included,
	// and one dropped during them is not asked for its notes.
	attempt.check()
	await registered(d, epoch, ask.action)
	attempt.check()
	await ask.spendable(attempt)
	// No await between this and the wallet's seal, so an attempt `forget` ended meanwhile asks the wallet nothing.
	const seed = attempt.seed()
	const json = ask.intent(seed, text)
	const sealed = await sealedSpend(d.aztec, epoch, json, tee, attempt).catch(async (err: unknown) =>
		Promise.reject(await walletRefusal(err, d, checked, trust, ask.labels)),
	)
	// The same JSON the wallet parsed, so the page builds its payload from what the wallet read.
	const intent = SpendIntentV1Schema.parse(JSON.parse(json)) as ScreenedIntent
	const built = await intended(sealed.tx, d.targets, intent, checked, seed)
	const header = await anchorHeader(enclave.node, sealed.anchor).catch((err: unknown) => {
		if (err instanceof AnchorStale) attempt.drop()
		throw err
	})
	const expect = expectation(link, tee, sealed.anchor.hash, ask.exits(link))
	const ready: SealedReady = { sealed, built, header, link, expect }
	const anchorSec = header.globalVariables.timestamp
	const refused = (err: unknown) => asSealFailure(cappedAs(enclaveRefusal(err, checked, trust, anchorSec), ask.cap))
	return { ready, refused }
}

/** What the page asks of a screened S1: the enclave it sealed to, the link, the wallet's anchor and the exit messages. */
const expectation = (link: ValidityLink, tee: Address, anchorHash: Hex, exitMessageHashes: Hex[]): SpendS1Expectation => ({
	kind: "screened",
	tee,
	linkHash: linkHashV1(link.core),
	anchorHash,
	exitMessageHashes,
})
