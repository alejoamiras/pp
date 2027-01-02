/**
 * The ASP's signed record as the page takes it for a private send, before any wallet request: the bot's latest, read
 * within a size bound, then checked at the page's tip (`checkRecord`, in the allow list's worker) with the enclave's own
 * record checks, the lists against their roots and the margin the page keeps for its transaction to land, and last for
 * the label's path; here, the read and the check's answer in the page's words. The wallet checks the same record again
 * itself; this check only lets the page say why it stops, with nothing sent.
 */
import type { AspRecordTrust } from "@pp/bridge-core/asp-record"
import type { ValidityRequestFailure } from "@pp/bridge-core/validity-request"
import { MAX_ASP_RECORD_BYTES } from "@pp/bridge-core/wallet-schema"
import type { LabelState } from "@pp/label-paths"
import type { ValidityRefusal } from "@pp/tee-policy/refusals"
import { AllowListError, type AspRecordCode, type AspRecordFacts, BridgeFailure } from "../errors"
import type { CheckedRecord, RecordResult, Timer } from "../ports"
import { DOWNLOAD_LIMITS, downloadSnapshot } from "./snapshot-download"

/** A record the page will not send with: its code and what the page knows to say it with. */
export class AspRecordRefused extends BridgeFailure {
	constructor(code: AspRecordCode, facts?: AspRecordFacts) {
		super(code, facts ? { facts } : {})
		this.name = "AspRecordRefused"
	}
}

/** The bot's route for the latest signed record and its lists; a `botUrl` with a trailing slash names the same route. */
export const latestRecordUrl = (botUrl: string): string => `${botUrl.replace(/\/+$/, "")}/v1/records/latest`

/** Bounds on the record's download: `maxBytes` is the wallet's own bound, so a record the page takes the wallet reads. */
export type RecordLimits = { maxBytes: number; idleMs: number; totalMs: number }

/** The wallet's bound on the record, read with the snapshot's own waits. */
export const RECORD_LIMITS: RecordLimits = { ...DOWNLOAD_LIMITS, maxBytes: MAX_ASP_RECORD_BYTES }

/**
 * The oldest age a send takes a record at: the window less the margin the page keeps for its transaction to land.
 * @throws AspRecordRefused `ASP_RECORD_UNTRUSTED` for a margin at or past the window, which no record could meet
 */
export function oldestRecordAgeSec(trust: Pick<AspRecordTrust, "windowSec" | "marginSec">): bigint {
	const age = trust.windowSec - trust.marginSec
	if (age <= 0n) throw new AspRecordRefused("ASP_RECORD_UNTRUSTED")
	return age
}

export interface RecordReadDeps {
	fetch: typeof fetch
	timer: Timer
	limits: RecordLimits
}

/**
 * The text of the bot's latest record, as served. Nothing ends the download before its waits do.
 * @throws AspRecordRefused `ASP_RECORD_MISSING` for no record (404), a failed or slow download, one over the bound or
 *   not UTF-8
 */
export async function latestRecordText(botUrl: string, d: RecordReadDeps): Promise<string> {
	const text = await downloadSnapshot(latestRecordUrl(botUrl), d).catch(() => {
		throw new AspRecordRefused("ASP_RECORD_MISSING")
	})
	if (text === null) throw new AspRecordRefused("ASP_RECORD_MISSING")
	return text
}

/** The record checks' refusals in the page's words: none of them depends on the record's age. */
const BY_CHECK: Readonly<Partial<Record<ValidityRequestFailure | ValidityRefusal, AspRecordCode>>> = {
	ASP_RECORD_MALFORMED: "ASP_RECORD_MISSING",
	ASP_LISTS_MISMATCH: "ASP_RECORD_UNTRUSTED",
	INPUT_INVALID: "ASP_RECORD_UNTRUSTED",
	S1_ASP_WINDOW: "ASP_RECORD_UNTRUSTED",
	S1_ASP_RECORD: "ASP_RECORD_UNTRUSTED",
	S1_ASP_SIGNATURE: "ASP_RECORD_UNTRUSTED",
	S1_ASP_OBSERVATION: "ASP_RECORD_UNFIT",
}

/**
 * `S1_ASP_STALE` and the page's margin both read the record's age at `atSec`: one signed after it does not fit the
 * chain; an older one is too old, said with its age and the oldest the wallet takes (the window less the margin) only
 * when the age is past that limit. The age rounds up and the limit down, so the age said is always the larger.
 */
export function aged(signedAt: bigint, trust: AspRecordTrust, atSec: bigint): AspRecordRefused {
	if (signedAt > atSec) return new AspRecordRefused("ASP_RECORD_UNFIT")
	const age = atSec - signedAt
	const limit = trust.windowSec - trust.marginSec
	if (age <= limit) return new AspRecordRefused("ASP_RECORD_STALE")
	return new AspRecordRefused("ASP_RECORD_STALE", { ageMin: Number((age + 59n) / 60n), limitMin: Number(limit / 60n) })
}

/**
 * The refusal code `check` of the record checks, the page's or the enclave's, in the page's words, for a record signed at
 * `signedAt` and checked at `atSec`.
 * @returns undefined for a code that is no refusal of the record
 */
export function checkRefusal(
	check: string | undefined,
	signedAt: bigint,
	trust: AspRecordTrust,
	atSec: bigint,
): AspRecordRefused | undefined {
	if (check === "S1_ASP_STALE" || check === "ASP_RECORD_MARGIN") return aged(signedAt, trust, atSec)
	const code = check === undefined || !Object.hasOwn(BY_CHECK, check) ? undefined : BY_CHECK[check as keyof typeof BY_CHECK]
	return code === undefined ? undefined : new AspRecordRefused(code)
}

/**
 * A record check's result `r` in the page's words, its age read at the tip `atSec` it was checked at. A record that
 * leaves the label out is `ASP_LABEL_UNLISTED`; the posted allow list tells the caller which of the label's sentences
 * is true.
 * @throws AspRecordRefused `ASP_RECORD_MISSING` for text that is no record, `ASP_LABEL_UNLISTED`, else as
 *   `checkRefusal`; AllowListError `LIST_UNAVAILABLE` for a check that could not run, or a refusal the page has no
 *   words for, which no check gives
 */
export function recordOutcome(r: RecordResult, trust: AspRecordTrust, atSec: bigint): CheckedRecord {
	if (r.ok) return r.checked
	if (r.refusal === "check") throw checkRefusal(r.code, r.signedAt, trust, atSec) ?? new AllowListError("LIST_UNAVAILABLE")
	if (r.refusal === "missing") throw new AspRecordRefused("ASP_RECORD_MISSING")
	if (r.refusal === "unlisted") throw new AspRecordRefused("ASP_LABEL_UNLISTED")
	throw new AllowListError("LIST_UNAVAILABLE")
}

/**
 * A record observed at Ethereum block `signedL1Block` that leaves the label out, said with what the posted allow list
 * answers for the label and the block its record was observed at: on it at a later block is a record behind the post;
 * on it at the same block, which has one pool root and so one list, the two lists disagree, and "try again" is the
 * sentence that sends no listed user to leave; on it at an earlier block, or not on it, is a label left out, since a
 * removal always moves to a later block and the bot signs it before the registry posts it; no answer (`null`, or a
 * view the post has moved past) says neither. `label` names it in the sentence.
 */
export function unlistedBy(signedL1Block: bigint, posted: { state: LabelState; l1Block: bigint } | null, label?: string): AspRecordRefused {
	const facts = label === undefined ? undefined : { label }
	if (posted === null || posted.state === "STALE_ROOT") return new AspRecordRefused("ASP_LABEL_UNCHECKED", facts)
	const behind = posted.state === "ACTIVE" && signedL1Block <= posted.l1Block
	return new AspRecordRefused(behind ? "ASP_LABEL_BEHIND" : "ASP_LABEL_UNLISTED", facts)
}
