/**
 * The bot's signed ASP record, as a screened exit's request carries it: the latest one the bot signed, checked against
 * the key and window the ASP registry's preimage commits to, and fit for the anchor the exit is proven at.
 */
import { aspTrustOf, ValidityRequestError } from "@pp/bridge-core/asp-record"
import { type AspRecordTrust, parseSignedAspLists, type SignedAspLists, type ValidityLink } from "@pp/bridge-core/validity-request"
import { GuardError } from "../guards"
import { CanaryError } from "../report"
import { sleep } from "./poll"

/**
 * The bot's latest signed record and lists, or `undefined` while it has signed none since it started.
 * @throws CanaryError `BOT_RECORD` for any other answer, or one that is not a signed record
 */
export async function latestAspRecord(botUrl: string, f: typeof fetch = fetch): Promise<SignedAspLists | undefined> {
	const res = await f(`${botUrl}/v1/records/latest`, { signal: AbortSignal.timeout(10_000) })
	if (res.status === 404) return undefined
	if (!res.ok) throw new CanaryError("FAILED", "BOT_RECORD", `HTTP ${res.status} for the bot's latest record`)
	try {
		return parseSignedAspLists(await res.json())
	} catch (e) {
		throw new CanaryError("FAILED", "BOT_RECORD", `the bot's latest record does not parse: ${(e as Error).message}`)
	}
}

/**
 * The trust a screened request is checked under, as the page and the wallet derive it from `link`: the ASP key and
 * window the registry's preimage commits to, the registry the hub's preimage names, and the wallet's margin.
 * @throws GuardError `bot` when the preimages hold no usable key, window or registry, or the window leaves nothing of
 *   the margin: a refusal before any key, as a record signed by another key is
 */
export function screenedTrustOf(link: Pick<ValidityLink, "core" | "proof">): AspRecordTrust {
	let t: AspRecordTrust
	try {
		t = aspTrustOf(link)
	} catch (e) {
		if (!(e instanceof ValidityRequestError)) throw e
		throw new GuardError("bot", `the link's preimages hold no usable ASP key, window or registry (${e.code})`)
	}
	if (t.marginSec >= t.windowSec)
		throw new GuardError(
			"bot",
			`the ASP registry's window of ${t.windowSec} s leaves nothing of the ${t.marginSec} s margin a request keeps for its transaction`,
		)
	return t
}

/**
 * How `x` stands against an anchor at `anchorTime`: `fits` when it was signed at or before it and is still young enough
 * to leave the margin; `ahead` when signed after it (a later anchor fits); `stale` when too old (a later record fits).
 */
export function recordFit(x: SignedAspLists, t: AspRecordTrust, anchorTime: bigint): "fits" | "ahead" | "stale" {
	const age = anchorTime - x.signed.signedAt
	if (age < 0n) return "ahead"
	return age <= t.windowSec - t.marginSec ? "fits" : "stale"
}

/** What the preflight reads for the bot's record: the record, the node's tip time, and the record's check at an anchor. */
export type RecordIo = {
	record(): Promise<SignedAspLists | undefined>
	tipTime(): Promise<bigint | undefined>
	/** Throws when `x` does not pass for an anchor at `anchorTime`. */
	verify(x: SignedAspLists, anchorTime: bigint): void
}

const refuseRecord = (detail: string): never => {
	throw new GuardError("bot", detail)
}

/**
 * Waits until the bot's latest record fits the node's tip. Each read checks the record at its own signing time first,
 * so a wrong signature, key or list refuses at once; a record only ahead of the tip or stale is read again every
 * `pollMs` until `deadline`, since the next block or the bot's next signing fits.
 * @throws GuardError `bot` when the bot serves no record or the node no tip, the record fails, or it does not fit by `deadline`
 */
export async function fittingRecord(
	io: RecordIo,
	t: AspRecordTrust,
	o: { deadline: number; pollMs: number; log(line: string): void },
): Promise<void> {
	for (let waited = false; ; waited = true) {
		const record = (await io.record()) ?? refuseRecord("the bot serves no signed record: it signs none, or has not since it started")
		const tip = (await io.tipTime()) ?? refuseRecord("the node serves no tip to check the bot's record against")
		const pass = (anchorTime: bigint, where: string) => {
			try {
				io.verify(record, anchorTime)
			} catch (e) {
				refuseRecord(`the bot's latest record does not pass ${where}: ${(e as Error).message}`)
			}
		}
		pass(record.signed.signedAt, "when it was signed")
		const fit = recordFit(record, t, tip)
		if (fit === "fits") return pass(tip, "at the tip")
		const left = o.deadline - Date.now()
		if (left <= 0) refuseRecord(`the bot's latest record is still ${fit} at the node's tip`)
		if (!waited)
			o.log(`the bot's latest record is ${fit} at the node's tip; reading it again until ${new Date(o.deadline).toISOString()}`)
		await sleep(Math.min(o.pollMs, left))
	}
}
