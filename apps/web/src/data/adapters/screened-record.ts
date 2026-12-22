/**
 * The ASP's signed record as the page takes it for a private send, before any wallet request: the bot's latest, read
 * within a size bound, then checked at the page's tip with the enclave's own record checks, the lists against their
 * roots and the margin the page keeps for its transaction to land, and last for the label's path. The wallet checks the
 * same record again itself; this check only lets the page say why it stops, with nothing sent.
 */
import { type AspRecordTrust, parseSignedAspLists, verifiedAspRecord } from "@pp/bridge-core/asp-record"
import { ValidityRequestError } from "@pp/bridge-core/validity-request"
import { MAX_ASP_RECORD_BYTES } from "@pp/bridge-core/wallet-schema"
import type { SignedAspRecordV1 } from "@pp/bridge-spec/aztec/asp-record"
import { type AspSnapshot, type LabelPath, type LabelState, pathFor } from "@pp/label-paths"
import { AllowListError, type AspRecordCode, type AspRecordFacts, BridgeFailure } from "../errors"
import type { Timer } from "../ports"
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

export interface RecordReadDeps {
	fetch: typeof fetch
	timer: Timer
	limits: RecordLimits
	signal?: AbortSignal
}

/**
 * The text of the bot's latest record, as served.
 * @throws AspRecordRefused `ASP_RECORD_MISSING` for no record (404), a failed or slow download, one over the bound or
 *   not UTF-8; AllowListError `LIST_CANCELLED` when `signal` aborts
 */
export async function latestRecordText(botUrl: string, d: RecordReadDeps): Promise<string> {
	const text = await downloadSnapshot(latestRecordUrl(botUrl), d).catch((err: unknown) => {
		if (err instanceof AllowListError && err.code === "LIST_CANCELLED") throw err
		throw new AspRecordRefused("ASP_RECORD_MISSING")
	})
	if (text === null) throw new AspRecordRefused("ASP_RECORD_MISSING")
	return text
}

/** A checked record: the signed part the wallet's request carries, the lists for paths, and the label's path. */
export type CheckedRecord = { liveness: SignedAspRecordV1; snapshot: AspSnapshot; path: LabelPath }

/** The record checks' refusals in the page's words: none of them depends on the record's age. */
const BY_CHECK: Readonly<Record<string, AspRecordCode>> = {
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
	const code = check === undefined || !Object.hasOwn(BY_CHECK, check) ? undefined : BY_CHECK[check]
	return code === undefined ? undefined : new AspRecordRefused(code)
}

/** The record check's failure `err` in the page's words, as `checkRefusal`; undefined for one that is no refusal. */
export function recordRefusal(err: unknown, signedAt: bigint, trust: AspRecordTrust, atSec: bigint): AspRecordRefused | undefined {
	if (!(err instanceof ValidityRequestError)) return undefined
	return checkRefusal(err.code === "POLICY_REFUSED" ? err.refusal : err.code, signedAt, trust, atSec)
}

/**
 * `text` checked for a send from `label` at the page's tip time `tipSec`, under `trust` (the link's, with the page's
 * margin). A record that leaves the label out is `ASP_LABEL_UNLISTED`; the posted allow list tells the caller which
 * of the label's sentences is true.
 * @throws AspRecordRefused `ASP_RECORD_MISSING` for text that is no record, else as `recordRefusal`;
 *   `ASP_LABEL_UNLISTED`; any other failure of the checks as it is
 */
export function checkedRecord(text: string, trust: AspRecordTrust, tipSec: bigint, label: bigint): CheckedRecord {
	let lists: ReturnType<typeof parseSignedAspLists>
	try {
		lists = parseSignedAspLists(JSON.parse(text))
	} catch {
		throw new AspRecordRefused("ASP_RECORD_MISSING")
	}
	let checked: ReturnType<typeof verifiedAspRecord>
	try {
		checked = verifiedAspRecord(lists, trust, tipSec)
	} catch (err) {
		throw recordRefusal(err, lists.signed.signedAt, trust, tipSec) ?? err
	}
	const path = pathFor(checked.snapshot, label)
	if (path === null) throw new AspRecordRefused("ASP_LABEL_UNLISTED")
	return { ...checked, path }
}

/**
 * A record that leaves the label out, said with what the posted allow list answers for the label: not on it either,
 * already on it (the record is older than the post), or no answer (`null`, or a view the post has moved past). `label`
 * names it in the sentence.
 */
export function unlistedBy(posted: LabelState | null, label?: string): AspRecordRefused {
	const facts = label === undefined ? undefined : { label }
	if (posted === "ABSENT") return new AspRecordRefused("ASP_LABEL_UNLISTED", facts)
	return new AspRecordRefused(posted === "ACTIVE" ? "ASP_LABEL_BEHIND" : "ASP_LABEL_UNCHECKED", facts)
}
