/**
 * The bot's signed ASP record, as a screened exit's request carries it: the latest one the bot signed, checked against
 * the key and window the ASP registry's preimage commits to, and fit for the anchor the exit is proven at.
 */
import { type AspRecordTrust, parseSignedAspLists, type SignedAspLists, type ValidityLink } from "@pp/bridge-core/validity-request"
import type { Hex } from "viem"
import { CanaryError } from "../report"

/** The part of the registry's window a request keeps for its transaction to land: a screened spend expires 600 s after its anchor. */
export const ASP_MARGIN_SEC = 300n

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
 * The trust a screened request is checked under: the ASP key and window the registry's preimage commits to, bound to
 * the link's chain and rollup and to `registry`, the ASP registry's L2 address.
 * @throws CanaryError `BOT_RECORD` when the preimage holds no key or window
 */
export function aspTrustOf(link: ValidityLink, registry: Hex, marginSec = ASP_MARGIN_SEC): AspRecordTrust {
	const [, , , signer, window] = link.proof.aspRegistryPreimage.constructorArgs
	if (!signer || !window) throw new CanaryError("FAILED", "BOT_RECORD", "the ASP registry's preimage holds no key and window")
	return {
		signer: `0x${signer.toBigInt().toString(16).padStart(40, "0")}`,
		windowSec: window.toBigInt(),
		binding: { chainId: link.core.chainId, rollupVersion: link.core.rollupVersion, registry },
		marginSec,
	}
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
