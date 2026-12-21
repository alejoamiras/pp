/**
 * The ASP's signed record as a client takes it, with the two leaf lists behind its roots: read from its version-1 wire
 * form, then checked against what the client trusts before any path is built from the lists or any screened request
 * is sent. The record checks are the enclave's own, copied from tee-policy's `checkAspLiveness` with its order and
 * codes, and `asp-record.test.ts` runs both on the same records so the copy cannot drift from the enclave's check.
 * A record that passes here is no promise that the enclave signs: it says only that the enclave's record checks pass
 * at `anchorTime`, with the caller's margin left of the window.
 */
import {
	type AspRecordBindingV1,
	type AspRecordV1,
	aspRecordDigestV1,
	MAX_OBSERVATION_LAG,
	type SignedAspRecordV1,
} from "@pp/bridge-spec/aztec/asp-record"
import { combineRoots } from "@pp/bridge-spec/lean-imt-path"
import { type AspSnapshot, MAX_LEAVES, parseAspSnapshotUnverified, SnapshotError, verifySnapshot } from "@pp/label-paths"
import type { ValidityRefusal } from "@pp/tee-policy/refusals"
import { AspLivenessSchema } from "@pp/tee-policy/requests"
import { canonicalSigner } from "@pp/tee-policy/s1"
import { fail, ValidityRequestError } from "./errors"

type Hex = `0x${string}`

/** A signed record and the leaves (`hash_1(label)`) of its pool and birth lists, birth leaves ascending. */
export type SignedAspLists = { signed: SignedAspRecordV1; lists: { pool: readonly bigint[]; birth: readonly bigint[] } }

/**
 * What the client trusts: the ASP key's L1 address and the window, from the registry's preimage; the binding, from the
 * deployment the client pins; and `marginSec`, the part of the window the client keeps for its transaction to land.
 */
export type AspRecordTrust = { signer: Hex; windowSec: bigint; binding: AspRecordBindingV1; marginSec: bigint }

const U32_LIMIT = 1n << 32n
const RECORD_KEYS: readonly (keyof AspRecordV1)[] = ["sequence", "poolRoot", "birthRoot", "l1Block", "rootTime", "root", "priorRoot"]

/** `v` when it is an object with exactly `keys`, else `ASP_RECORD_MALFORMED`. */
function keyed(v: unknown, keys: readonly string[]): Record<string, unknown> {
	if (typeof v !== "object" || v === null || Array.isArray(v)) return fail("ASP_RECORD_MALFORMED")
	const ok = Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k))
	return ok ? (v as Record<string, unknown>) : fail("ASP_RECORD_MALFORMED")
}

/** `f()`, with label-paths' list refusals read as `RootMismatch` → `ASP_LISTS_MISMATCH`, any other → `ASP_RECORD_MALFORMED`. */
function lists<T>(f: () => T): T {
	try {
		return f()
	} catch (e) {
		if (e instanceof SnapshotError) return fail(e.code === "RootMismatch" ? "ASP_LISTS_MISMATCH" : "ASP_RECORD_MALFORMED")
		throw e
	}
}

/**
 * Reads the version-1 wire form `serializeSignedAspLists` writes: `{ version: 1, signed, lists: { pool, birth } }`,
 * every key exact, every number a decimal string. The signed record goes through the enclave's own request schema and
 * the lists through label-paths' snapshot parser, so each word is in the range the registry stores it in, each list
 * holds at most `MAX_LEAVES` leaves in [1, p), birth leaves ascend, and the sequence is at least 1. Roots and the
 * signature are not checked here; `verifiedAspRecord` checks them.
 * @throws ValidityRequestError `ASP_RECORD_MALFORMED`
 */
export function parseSignedAspLists(json: unknown): SignedAspLists {
	const o = keyed(json, ["version", "signed", "lists"])
	if (o.version !== 1) return fail("ASP_RECORD_MALFORMED")
	const record = keyed(keyed(o.signed, ["record", "signedAt", "signature"]).record, RECORD_KEYS)
	const l = keyed(o.lists, ["pool", "birth"])
	const signed = AspLivenessSchema.safeParse(o.signed)
	if (!signed.success) return fail("ASP_RECORD_MALFORMED")
	const { poolLeaves, birthLeaves } = lists(() =>
		parseAspSnapshotUnverified({
			sequence: record.sequence,
			poolRoot: record.poolRoot,
			birthRoot: record.birthRoot,
			poolLeaves: l.pool,
			birthLeaves: l.birth,
		}),
	)
	return { signed: signed.data, lists: { pool: poolLeaves, birth: birthLeaves } }
}

/** The version-1 wire form `parseSignedAspLists` reads back. It checks nothing. */
export function serializeSignedAspLists(x: SignedAspLists): string {
	const record = Object.fromEntries(RECORD_KEYS.map((k) => [k, x.signed.record[k].toString()]))
	return JSON.stringify({
		version: 1,
		signed: { record, signedAt: x.signed.signedAt.toString(), signature: x.signed.signature },
		lists: { pool: x.lists.pool.map(String), birth: x.lists.birth.map(String) },
	})
}

/** The record's digest, once `root` is its lists' roots combined and every word is in range; undefined otherwise. */
function digestOf(binding: AspRecordBindingV1, s: SignedAspRecordV1): Hex | undefined {
	const r = s.record
	try {
		if (r.root === combineRoots(r.poolRoot, r.birthRoot)) return aspRecordDigestV1(binding, r, s.signedAt)
	} catch {
		// A word out of its range.
	}
	return undefined
}

/** The enclave's code for the first of its record checks `s` fails at `anchorTime`, in its order; undefined if none. */
function enclaveRefusal(s: SignedAspRecordV1, t: AspRecordTrust, anchorTime: bigint): ValidityRefusal | undefined {
	if (t.windowSec < 1n || t.windowSec >= U32_LIMIT) return "S1_ASP_WINDOW"
	const digest = digestOf(t.binding, s)
	if (digest === undefined) return "S1_ASP_RECORD"
	if (canonicalSigner(digest, s.signature)?.address !== t.signer.toLowerCase()) return "S1_ASP_SIGNATURE"
	if (s.signedAt > anchorTime || anchorTime - s.signedAt > t.windowSec) return "S1_ASP_STALE"
	if (s.record.rootTime > s.signedAt || s.signedAt - s.record.rootTime > MAX_OBSERVATION_LAG) return "S1_ASP_OBSERVATION"
	return undefined
}

/**
 * Checks `x` for a request anchored at `anchorTime`, in order:
 * - the enclave's record checks: the window, the record's words and root, the signature by `t.signer` over `t.binding`,
 *   signed within the window before the anchor, and read at most `MAX_OBSERVATION_LAG` before it was signed;
 * - each list rebuilds its root in the record;
 * - at least `t.marginSec` of the window is left at the anchor.
 *
 * It returns copies: the signed record's seven fields and its signature, read one by one, for the request's ASP part,
 * and the lists as a snapshot for label-paths' `pathFor`, whose paths the caller gives `screenedValidityRequest`. A list
 * is copied only once its length is within `MAX_LEAVES`.
 * @throws ValidityRequestError `POLICY_REFUSED` with the enclave's own code (`S1_ASP_WINDOW`, `S1_ASP_RECORD`,
 *   `S1_ASP_SIGNATURE`, `S1_ASP_STALE`, `S1_ASP_OBSERVATION`); `ASP_RECORD_MALFORMED` for a list or sequence out of its
 *   range; `ASP_LISTS_MISMATCH`; `INPUT_INVALID` for a margin outside [0, window); `ASP_RECORD_MARGIN`
 */
export function verifiedAspRecord(
	x: SignedAspLists,
	t: AspRecordTrust,
	anchorTime: bigint,
): { liveness: SignedAspRecordV1; snapshot: AspSnapshot } {
	const r = x.signed.record
	const record: AspRecordV1 = {
		sequence: r.sequence,
		poolRoot: r.poolRoot,
		birthRoot: r.birthRoot,
		l1Block: r.l1Block,
		rootTime: r.rootTime,
		root: r.root,
		priorRoot: r.priorRoot,
	}
	const liveness: SignedAspRecordV1 = { record, signedAt: x.signed.signedAt, signature: x.signed.signature }
	const refusal = enclaveRefusal(liveness, t, anchorTime)
	if (refusal) throw new ValidityRequestError("POLICY_REFUSED", refusal)
	const { pool, birth } = x.lists
	if (pool.length > MAX_LEAVES || birth.length > MAX_LEAVES) return fail("ASP_RECORD_MALFORMED")
	const { sequence, poolRoot, birthRoot } = record
	const snapshot: AspSnapshot = { sequence, poolRoot, birthRoot, poolLeaves: [...pool], birthLeaves: [...birth] }
	lists(() => verifySnapshot(snapshot))
	if (t.marginSec < 0n || t.marginSec >= t.windowSec) return fail("INPUT_INVALID")
	if (anchorTime - liveness.signedAt > t.windowSec - t.marginSec) return fail("ASP_RECORD_MARGIN")
	return { liveness, snapshot }
}
