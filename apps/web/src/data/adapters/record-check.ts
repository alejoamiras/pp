/**
 * The ASP record's checks for a screened spend, as the allow list's worker runs them: plain data in and out, and none of
 * the page's words, which `recordOutcome` gives the result. Imports nothing from the validity-request entry, which
 * would bundle contract artifacts into the worker.
 */
import { parseSignedAspLists, ValidityRequestError, verifiedAspRecord } from "@pp/bridge-core/asp-record"
import { type LabelPath, pathFor } from "@pp/label-paths"
import type { RecordCheck, RecordResult } from "../ports"

/**
 * `c.text` checked for a spend from `c.labels` at `c.tipSec` under `c.trust`: the enclave's record checks and the margin,
 * then the lists against their roots, the costly part once, then each label's path.
 * @throws anything but a refusal of the record, which the caller takes for a check that could not run
 */
export function checkRecord(c: RecordCheck): RecordResult {
	let lists: ReturnType<typeof parseSignedAspLists>
	try {
		lists = parseSignedAspLists(JSON.parse(c.text))
	} catch {
		return { ok: false, refusal: "missing" }
	}
	let checked: ReturnType<typeof verifiedAspRecord>
	try {
		checked = verifiedAspRecord(lists, c.trust, c.tipSec)
	} catch (err) {
		if (!(err instanceof ValidityRequestError)) throw err
		const code = (err.code === "POLICY_REFUSED" ? err.refusal : undefined) ?? err.code
		return { ok: false, refusal: "check", code, signedAt: lists.signed.signedAt }
	}
	const paths = new Map<bigint, LabelPath>()
	for (const label of c.labels) {
		const path = pathFor(checked.snapshot, label)
		if (path === null) return { ok: false, refusal: "unlisted", label, l1Block: checked.liveness.record.l1Block }
		paths.set(label, path)
	}
	// The lists stay here: a reply's structured clone is read on the main thread, and the main thread needs only these.
	return { ok: true, checked: { liveness: checked.liveness, paths } }
}
