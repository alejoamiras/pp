/**
 * The proxy's byte cap for each route: a bot route's is the page's own bound for what it reads there, so the proxy
 * refuses none the page would take for its size. Kept out of `proxy.ts`, so its routing loads none of the page's code.
 */
import { RECORD_LIMITS } from "../src/data/adapters/screened-record.ts"
import { MAX_SNAPSHOT_BYTES } from "../src/data/adapters/snapshot-download.ts"
import { ASP_CAP_BYTES, type BotKind, type Route } from "./proxy"

export const CAPS: Readonly<Record<"asp" | BotKind, number>> = {
	asp: ASP_CAP_BYTES,
	snapshots: MAX_SNAPSHOT_BYTES,
	records: RECORD_LIMITS.maxBytes,
}

export const capOf = (r: Route): number => (r.upstream === "asp" ? CAPS.asp : CAPS[r.kind])
