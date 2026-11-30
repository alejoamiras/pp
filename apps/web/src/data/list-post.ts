import { rootFresh } from "@pp/label-paths"
import type { AllowListCode } from "./errors"
import type { AllowListView } from "./ports"
import type { RootRecord } from "./stack-types"

/**
 * Chain seconds a checked spend may take from the anchor to its own proof's anchor: a label is
 * `ACTIVE` only if the record is still fresh that much later.
 */
export const PROVING_BUDGET_SEC = 300n

/** Whether `v`'s record is young enough to spend against at `v`'s time: the only part of a label's check that reads the time. */
export const spendFresh = (v: AllowListView): boolean => rootFresh(v.record, v.nowSec + PROVING_BUDGET_SEC)

/**
 * Whether a registry record carries lists. The registry refuses a post with a zero pool root, so a
 * zero one is no list: `unposted` before the first post, `resetting` once the registry's poster is
 * replaced, which clears the record until the new poster's first post.
 */
export type ListPost = "posted" | "resetting" | "unposted"

export const listPost = (r: Pick<RootRecord, "poolRoot" | "sequence">): ListPost =>
	r.poolRoot !== 0n ? "posted" : r.sequence === 0n ? "unposted" : "resetting"

/** What a check of a record without lists fails with: nothing to check until a post. */
export const NO_LIST_CODES: ReadonlySet<AllowListCode> = new Set(["LIST_RESETTING", "LIST_NOT_POSTED"])

/** Why a record without lists checks no label; `null` for a record that carries them. */
export function noListCode(r: Pick<RootRecord, "poolRoot" | "sequence">): AllowListCode | null {
	const post = listPost(r)
	return post === "posted" ? null : post === "resetting" ? "LIST_RESETTING" : "LIST_NOT_POSTED"
}
