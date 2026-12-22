/**
 * The ASP's signed record as a client takes it, with the two leaf lists behind its roots: read from its version-1 wire
 * form, then checked against what the client trusts before any path is built from the lists or any screened request
 * is sent. The record checks are the enclave's own `checkAspRecord`, which its `checkAspLiveness` runs first.
 * A record that passes here is no promise that the enclave signs: it says only that the enclave's record checks pass
 * at `anchorTime`, with the caller's margin left of the window.
 */
import type { AspRecordBindingV1, AspRecordV1, SignedAspRecordV1 } from "@pp/bridge-spec/aztec/asp-record"
import { type AspSnapshot, MAX_LEAVES, parseAspSnapshotUnverified, SnapshotError, verifySnapshot } from "@pp/label-paths"
import { checkAspRecord } from "@pp/tee-policy/asp"
import { publicInput } from "@pp/tee-policy/constrained"
import { ValidityRefusedError } from "@pp/tee-policy/refusals"
import { AspLivenessSchema } from "@pp/tee-policy/requests"
import { fail, ValidityRequestError } from "./errors"
import type { ValidityLink } from "./link"

/** What this module's checks throw, for a caller that must not load the validity-request entry and what it bundles. */
export { ValidityRequestError } from "./errors"

type Hex = `0x${string}`

/** A signed record and the leaves (`hash_1(label)`) of its pool and birth lists, birth leaves ascending. */
export type SignedAspLists = { signed: SignedAspRecordV1; lists: { pool: readonly bigint[]; birth: readonly bigint[] } }

/**
 * What the client trusts: the ASP key's L1 address and the window, from the registry's preimage; the binding, from the
 * deployment the client pins; and `marginSec`, the part of the window the client keeps for its transaction to land.
 */
export type AspRecordTrust = { signer: Hex; windowSec: bigint; binding: AspRecordBindingV1; marginSec: bigint }

/** The part of the record's window a client keeps, by default, for its transaction to land after the anchor. */
export const ASP_RECORD_MARGIN_SEC = 300n

/** The bounds the policy's link check holds the registry's ASP key and window to. */
const L1_ADDRESS_LIMIT = 1n << 160n
const U32_LIMIT = 1n << 32n

/**
 * The trust a screened request on `link` is checked under, from the link alone: the ASP key and window its ASP
 * registry's preimage commits to, within the policy's bounds, and the binding of its chain, its rollup and the registry
 * its hub's preimage names. `marginSec` is the caller's.
 * @throws ValidityRequestError `MANIFEST_INCOMPLETE` when the registry is missing or zero, or the key or the window is
 *   missing or out of its bounds
 */
export function aspTrustOf(link: Pick<ValidityLink, "core" | "proof">, marginSec: bigint = ASP_RECORD_MARGIN_SEC): AspRecordTrust {
	const registry = link.proof.hubPreimage.constructorArgs[2]
	const [, , , signer, window] = link.proof.aspRegistryPreimage.constructorArgs.map((a) => a.toBigInt())
	if (registry === undefined || registry.isZero() || signer === undefined || window === undefined) return fail("MANIFEST_INCOMPLETE")
	if (!(signer > 0n && signer < L1_ADDRESS_LIMIT && window > 0n && window < U32_LIMIT)) return fail("MANIFEST_INCOMPLETE")
	return {
		signer: `0x${signer.toString(16).padStart(40, "0")}`,
		windowSec: window,
		binding: { chainId: link.core.chainId, rollupVersion: link.core.rollupVersion, registry: registry.toString() as Hex },
		marginSec,
	}
}

const RECORD_KEYS: readonly (keyof AspRecordV1)[] = ["sequence", "poolRoot", "birthRoot", "l1Block", "rootTime", "root", "priorRoot"]

/** `v` when it is an object with exactly `keys`, else `ASP_RECORD_MALFORMED`. */
function keyed(v: unknown, keys: readonly string[]): Record<string, unknown> {
	if (typeof v !== "object" || v === null || Array.isArray(v)) return fail("ASP_RECORD_MALFORMED")
	const ok = Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k))
	return ok ? (v as Record<string, unknown>) : fail("ASP_RECORD_MALFORMED")
}

/**
 * label-paths checks lists inside a snapshot, which names a post and so a sequence of at least 1. A record's sequence is
 * the registry's when the bot observed the lists, 0 before the first post, and only the enclave's schema bounds it, so
 * the lists are checked beside this stand-in.
 */
const LISTS_ONLY_SEQUENCE = 1n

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
 * the lists through label-paths' snapshot parser, so each word is in the range the registry stores it in (the sequence
 * 0 included), each list holds at most `MAX_LEAVES` leaves in [1, p), and birth leaves ascend. Roots and the signature
 * are not checked here; `verifiedAspRecord` checks them.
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
			sequence: LISTS_ONLY_SEQUENCE.toString(),
			poolRoot: record.poolRoot,
			birthRoot: record.birthRoot,
			poolLeaves: l.pool,
			birthLeaves: l.birth,
		}),
	)
	return { signed: signed.data, lists: { pool: poolLeaves, birth: birthLeaves } }
}

/** The version-1 wire form `parseSignedAspLists` reads back, the signature in lower case. It checks nothing. */
export function serializeSignedAspLists(x: SignedAspLists): string {
	const record = Object.fromEntries(RECORD_KEYS.map((k) => [k, x.signed.record[k].toString()]))
	return JSON.stringify({
		version: 1,
		signed: { record, signedAt: x.signed.signedAt.toString(), signature: x.signed.signature.toLowerCase() },
		lists: { pool: x.lists.pool.map(String), birth: x.lists.birth.map(String) },
	})
}

/** The enclave's record checks on `s` at `anchorTime`, its refusal reported as `POLICY_REFUSED` with its own code. */
function enclaveRecordCheck(s: SignedAspRecordV1, t: AspRecordTrust, anchorTime: bigint): void {
	const trusted = "the client's trust, from the deployment it pins"
	const trust = {
		signer: publicInput(t.signer, trusted),
		windowSec: publicInput(t.windowSec, trusted),
		binding: publicInput(t.binding, trusted),
		anchorTime: publicInput(anchorTime, "the anchor the client builds its request at"),
	}
	try {
		checkAspRecord(s, trust)
	} catch (e) {
		if (e instanceof ValidityRefusedError) throw new ValidityRequestError("POLICY_REFUSED", e.code)
		throw e
	}
}

/**
 * Checks `x` for a request anchored at `anchorTime`, in order:
 * - the enclave's record checks: the window, the record's words and root, the signature by `t.signer` over `t.binding`,
 *   signed within the window before the anchor, and read at most `MAX_OBSERVATION_LAG` before it was signed;
 * - at least `t.marginSec` of the window is left at the anchor;
 * - each list rebuilds its root in the record, the one costly check, so it runs last.
 *
 * It returns copies: the signed record's seven fields and its signature, read one by one, for the request's ASP part,
 * and the lists as a snapshot for label-paths' `pathFor`, whose paths the caller gives `screenedValidityRequest`. The
 * snapshot carries the record's sequence, which `pathFor` does not read and which is 0 for a record signed before the
 * registry's first post. A list is copied only once its length is within `MAX_LEAVES`.
 * @throws ValidityRequestError `POLICY_REFUSED` with the enclave's own code (`S1_ASP_WINDOW`, `S1_ASP_RECORD`,
 *   `S1_ASP_SIGNATURE`, `S1_ASP_STALE`, `S1_ASP_OBSERVATION`); `INPUT_INVALID` for a margin outside [0, window);
 *   `ASP_RECORD_MARGIN`; `ASP_RECORD_MALFORMED` for a list out of its range; `ASP_LISTS_MISMATCH`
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
	enclaveRecordCheck(liveness, t, anchorTime)
	if (t.marginSec < 0n || t.marginSec >= t.windowSec) return fail("INPUT_INVALID")
	if (anchorTime - liveness.signedAt > t.windowSec - t.marginSec) return fail("ASP_RECORD_MARGIN")
	const { pool, birth } = x.lists
	if (pool.length > MAX_LEAVES || birth.length > MAX_LEAVES) return fail("ASP_RECORD_MALFORMED")
	const { sequence, poolRoot, birthRoot } = record
	const snapshot: AspSnapshot = { sequence, poolRoot, birthRoot, poolLeaves: [...pool], birthLeaves: [...birth] }
	lists(() => verifySnapshot({ ...snapshot, sequence: LISTS_ONLY_SEQUENCE }))
	return { liveness, snapshot }
}
