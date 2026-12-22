/**
 * What the allow-list worker does with one request, apart from the worker itself so it runs in a
 * test. It holds one snapshot, for one record's lists, and the verified trees `LabelPathCache` keeps
 * for it. A snapshot's declared roots and its lists' lengths must be the record's before anything is
 * hashed, and both lists must build to their roots before it is held: a check never builds a tree.
 */
import { type AspSnapshot, LabelPathCache, parseAspSnapshotUnverified, SnapshotError } from "@pp/label-paths"
import { checkRecord } from "./record-check"
import type { JobReply, JobRequest, ListFailure } from "./snapshot-protocol"

/** Progress replies per tree build, at most: one per percent. */
const PROGRESS_STEPS = 100

/** A list whose own fields fail is not the chain's list either; only a list longer than any tree can hold is oversized. */
function failureOf(err: unknown): ListFailure {
	if (err instanceof SnapshotError && err.code === "TooManyLeaves") return "OVERSIZED"
	if (err instanceof SnapshotError || err instanceof SyntaxError) return "MISMATCH"
	throw err
}

export function snapshotJobs(post: (reply: JobReply) => void) {
	let held: { key: string; snapshot: AspSnapshot } | null = null
	let step = -1
	const cache = new LabelPathCache({
		onProgress(hashed, total) {
			const now = Math.floor((hashed * PROGRESS_STEPS) / total)
			// A build's first hash always reports, so a short build after another one still shows.
			if (now === step && hashed > 1) return
			step = now
			post({ kind: "progress", hashed, total })
		},
	})

	function load(req: Extract<JobRequest, { kind: "load" }>): JobReply {
		held = null
		const snapshot = parseAspSnapshotUnverified(JSON.parse(req.text))
		const { lists } = req
		const roots = snapshot.poolRoot === lists.poolRoot && snapshot.birthRoot === lists.birthRoot
		const lengths = BigInt(snapshot.poolLeaves.length) === lists.poolSize && BigInt(snapshot.birthLeaves.length) === lists.birthSize
		if (!roots || !lengths) return { kind: "failed", failure: "MISMATCH" }
		cache.verify(snapshot)
		held = { key: req.key, snapshot }
		return { kind: "loaded" }
	}

	function check(req: Extract<JobRequest, { kind: "check" }>): JobReply {
		if (held?.key !== req.key) return { kind: "failed", failure: "NOT_LOADED" }
		try {
			return { kind: "checked", result: cache.check(req.record, held.snapshot, req.label) }
		} catch (err) {
			// A check that throws drops the snapshot: nothing more is checked against it.
			held = null
			throw err
		}
	}

	/** A private send's record check holds nothing, so the list held stays for the checks after it, whatever it answers. */
	function record(req: Extract<JobRequest, { kind: "record" }>): JobReply {
		try {
			return { kind: "recordChecked", result: checkRecord(req.check) }
		} catch {
			return { kind: "recordChecked", result: { ok: false, refusal: "unchecked" } }
		}
	}

	return {
		handle(req: JobRequest): void {
			let reply: JobReply
			try {
				if (req.kind === "record") reply = record(req)
				else reply = req.kind === "load" ? load(req) : check(req)
			} catch (err) {
				reply = { kind: "failed", failure: failureOf(err) }
			}
			post(reply)
		},
	}
}
