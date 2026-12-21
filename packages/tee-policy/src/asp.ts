/**
 * The ASP check of a screened request (D7 (b), timed): a record the registry's ASP key signed within the registry's
 * window before the anchor, over an observation at most `MAX_OBSERVATION_LAG` older than its signing, and the
 * request's labels proven against one of that record's live roots, as the token's `check_labels` proves them. A
 * ragequit never reaches this module: it is called on screened paths only.
 */
import {
	type AspRecordBindingV1,
	type AspRecordV1,
	aspRecordDigestV1,
	MAX_OBSERVATION_LAG,
	type SignedAspRecordV1,
} from "@pp/bridge-spec/aztec/asp-record"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { aspLeaf } from "@pp/bridge-spec/hash"
import { assertLeanImtMemberOf, combineRoots, type LabelPath } from "@pp/bridge-spec/lean-imt-path"
import { type Constrained, markConstrained } from "./constrained"
import type { AspMembership } from "./policy-signer"
import { type ValidityRefusal, ValidityRefusedError } from "./refusals"
import { canonicalSigner } from "./s1"

type Hex = `0x${string}`

const U32_LIMIT = 1n << 32n

/**
 * What the check trusts, each a value the caller has constrained: the ASP key's L1 address and the window, from the
 * registry's preimage; the chain and rollup version from `core`, and the registry's address; the anchor's time.
 */
export type AspTrust = { signer: Hex; windowSec: bigint; binding: AspRecordBindingV1; anchorTime: bigint }

/** The live root every member proved against, and the labels they proved. */
export type AspLive = { root: bigint; labels: ReadonlySet<bigint> }

const refuse = (code: ValidityRefusal): never => {
	throw new ValidityRefusedError(code)
}

/** The record's digest, once `root` is the lists' root and every word is in range: anything else is no posted record. */
function digestOf(binding: AspRecordBindingV1, liveness: SignedAspRecordV1): Hex {
	const r: AspRecordV1 = liveness.record
	try {
		if (r.root === combineRoots(r.poolRoot, r.birthRoot)) return aspRecordDigestV1(binding, r, liveness.signedAt)
	} catch {
		// A word out of its range.
	}
	return refuse("S1_ASP_RECORD")
}

function pathOf(m: AspMembership): LabelPath {
	if (m.path.depth === 0) return refuse("S1_ASP_PATH")
	return { index: m.path.index, depth: m.path.depth, siblings: m.path.siblings.map((s) => s.toBigInt()) }
}

/** The root `m` proves: `root`, or `prior` when it is not 0. Later members pass the first's root and 0, as `check_labels`. */
function provenRoot(m: AspMembership, root: bigint, prior: bigint): bigint {
	const label = m.label.toBigInt()
	if (label < 1n || label >= Fr.MODULUS) return refuse("S1_ASP_LABEL")
	const path = pathOf(m)
	try {
		return assertLeanImtMemberOf(aspLeaf(label), path, root, prior)
	} catch (e) {
		const code = (e as { code?: string }).code
		return refuse(code === "NotMember" || code === "ZeroRoot" ? "S1_ASP_NOT_MEMBER" : "S1_ASP_PATH")
	}
}

/**
 * The record half of `checkAspLiveness`: the window, then the record's words and root, its signature by the trusted key
 * over the trusted binding, its signing within the window before the anchor, and its observation at most
 * `MAX_OBSERVATION_LAG` before its signing. A client runs it before it sends a request, to be refused as the policy
 * refuses.
 * @throws ValidityRefusedError with the code of the first check that fails, in `VALIDITY_REFUSALS`' ASP order
 */
export function checkAspRecord(liveness: SignedAspRecordV1, t: { readonly [K in keyof AspTrust]: Constrained<AspTrust[K]> }): void {
	if (t.windowSec < 1n || t.windowSec >= U32_LIMIT) refuse("S1_ASP_WINDOW")
	const { record, signedAt, signature } = liveness
	const digest = digestOf(t.binding, liveness)
	if (canonicalSigner(digest, signature)?.address !== t.signer.toLowerCase()) refuse("S1_ASP_SIGNATURE")
	if (signedAt > t.anchorTime || t.anchorTime - signedAt > t.windowSec) refuse("S1_ASP_STALE")
	if (record.rootTime > signedAt || signedAt - record.rootTime > MAX_OBSERVATION_LAG) refuse("S1_ASP_OBSERVATION")
}

/**
 * Checks a screened request's ASP part against what the caller trusts: its record (`checkAspRecord`), then its members.
 * @throws ValidityRefusedError with the code of the first check that fails, in `VALIDITY_REFUSALS`' ASP order
 */
export function checkAspLiveness(
	asp: { liveness: SignedAspRecordV1; members: AspMembership[] } | undefined,
	t: { readonly [K in keyof AspTrust]: Constrained<AspTrust[K]> },
): Constrained<AspLive> {
	if (!asp) return refuse("S1_ASP_MISSING")
	checkAspRecord(asp.liveness, t)
	const { record } = asp.liveness
	const [first, ...rest] = asp.members
	if (!first) return refuse("S1_ASP_NO_MEMBER")
	const root = provenRoot(first, record.root, record.priorRoot)
	for (const m of rest) provenRoot(m, root, 0n)
	return markConstrained({ root, labels: new Set(asp.members.map((m) => m.label.toBigInt())) }, "a signed record's live root")
}
