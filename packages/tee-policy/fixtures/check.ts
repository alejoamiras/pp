/**
 * What `fixtures:check` holds a recording to, offline. Each check returns problems as text and throws nothing, so
 * one run names every problem of every file. A problem names a recording and a check, never a value from it.
 */
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import type { GrumpkinScalar } from "@aztec-labs/foundation/curves/grumpkin"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { validityDigestV1 } from "@pp/bridge-spec/aztec/validity"
import { inArchive as foldIn } from "../src/archive"
import { publicInput } from "../src/constrained"
import type { ArchiveWitness, SettleRequestV2, ValidityRequestV1 } from "../src/policy-signer"
import { type SettleRefusal, ValidityRefusedError } from "../src/refusals"
import { checkSettle, SettleRefusedError } from "../src/settle"
import { checkValidity } from "../src/validity"
import { verifyAndDecodeArchivedTxEffects, verifyAndDecodeTxEffectsAtAnchor } from "../src/verify-and-decode-tx-effects"
import { fixtureNhkMs } from "./accounts"
import { publishedS1 } from "./scenarios"
import { LOCAL_CHAIN_ID, type Recording, RecordingSchema, type RecordingSpec } from "./schema"

/** Whether `check` resolves; a rejection is the problem `what`. */
async function holds(what: string, check: () => Promise<unknown>): Promise<string[]> {
	try {
		await check()
		return []
	} catch {
		return [what]
	}
}

const inArchive = (w: ArchiveWitness, root: Fr) => foldIn(w, publicInput(root, "the archive root the request names"))

const TX = "tx is not in archiveRoot"
const MESSAGE = "tx has no message at indexInTx"
const ANCHOR = "anchor is not in archiveRoot"
const REG = "reg.archive is not in archiveRoot"

/**
 * The one hint problem a refused settle recording may have: the one its rule refuses it for. Every other hint must fold,
 * and every hint of a validity recording.
 */
const EXEMPT: Partial<Record<SettleRefusal, string>> = {
	S2_TX_NOT_IN_ARCHIVE: TX,
	S2_NO_MESSAGE: MESSAGE,
	S2_ANCHOR: ANCHOR,
	S2_SIGNER_UNREGISTERED: REG,
}

/**
 * The settle request's hints against the archive it names: T's effect is a leaf of a block in it, with a message at
 * `indexInTx`, and both of the request's headers are in it. S1, its signer's leaf and the S1 rules are the policy's.
 */
export async function settleHintProblems(req: SettleRequestV2): Promise<string[]> {
	let root: Fr
	try {
		root = Fr.fromHexString(req.archiveRoot)
	} catch {
		return ["archiveRoot is not a field element"]
	}
	return [
		...(await holds(TX, () => verifyAndDecodeArchivedTxEffects(req.tx, publicInput(root, "the archive root the request names")))),
		// The decoded effect's messages are the hint's, so this holds whether or not the effect folds.
		...(req.tx.txEffectsHints.txEffect.l2ToL1Msgs[req.indexInTx] === undefined ? [MESSAGE] : []),
		...(await holds(ANCHOR, () => inArchive(req.anchor, root))),
		...(await holds(REG, () => inArchive(req.reg.archive, root))),
	]
}

/** Each spend's creating tx against the request's anchor. Its S1, leaves and witnesses are the policy's to check. */
export async function validityHintProblems(req: ValidityRequestV1): Promise<string[]> {
	const anchor = publicInput(req.anchor, "the anchor the request names")
	const each = await Promise.all(
		req.spends.map((s, i) =>
			holds(`spends[${i}].creation.tx is not at the anchor`, () => verifyAndDecodeTxEffectsAtAnchor(s.creation.tx, anchor)),
		),
	)
	return each.flat()
}

/** The policy check a recording's method runs, its name, and the error it refuses with. */
function policyOf(r: Recording) {
	return r.method === "signValidity"
		? { name: "checkValidity", run: () => checkValidity(r.request), Refused: ValidityRefusedError }
		: { name: "checkSettle", run: () => checkSettle(r.request), Refused: SettleRefusedError }
}

/**
 * The recording's verdict against the policy itself: its method's check (`checkValidity` or `checkSettle`) must
 * accept an accepted recording and refuse a refused one with its rule.
 */
export async function replayProblems(r: Recording): Promise<string[]> {
	const policy = policyOf(r)
	try {
		await policy.run()
	} catch (e) {
		if (!(e instanceof policy.Refused)) return [`${r.name}: ${policy.name} failed outside its refusals`]
		if (r.expect === "accepted") return [`${r.name} expects acceptance, ${policy.name} refused it with ${e.code}`]
		return e.code === r.rule ? [] : [`${r.name} expects ${r.rule}, ${policy.name} refused it with ${e.code}`]
	}
	return r.expect === "accepted" ? [] : [`${r.name} expects ${r.rule}, ${policy.name} accepted it`]
}

/** The names that break the list: listed twice, recorded but unknown, pending but recorded, or neither recorded nor pending. */
export function listProblems(recorded: readonly string[], pending: readonly string[], specs: readonly RecordingSpec[]): string[] {
	const known = new Set(specs.map((s) => s.name))
	const has = new Set(recorded)
	const waits = new Set(pending)
	const twice = (names: readonly string[]) => names.filter((n, i) => names.indexOf(n) !== i)
	return [
		...twice(specs.map((s) => s.name)).map((n) => `${n} is listed twice`),
		...twice(pending).map((n) => `${n} is pending twice`),
		...recorded.filter((n) => !known.has(n)).map((n) => `${n} is not a known recording`),
		...pending.filter((n) => !known.has(n)).map((n) => `${n} is pending but not a known recording`),
		...pending.filter((n) => has.has(n)).map((n) => `${n} is recorded but still pending`),
		...specs.filter((s) => !has.has(s.name) && !waits.has(s.name)).map((s) => `${s.name} is missing and not pending`),
	]
}

/** The recording's name, method and verdict against its spec. */
export function specProblems(r: Recording, spec: RecordingSpec | undefined): string[] {
	if (!spec) return []
	const rule = (x: { expect: string; rule?: string }) => (x.expect === "refused" ? x.rule : undefined)
	const same = r.method === spec.method && r.expect === spec.expect && rule(r) === rule(spec)
	return same ? [] : [`${r.name} does not match its spec's method or verdict`]
}

/** The scenario the recording's name claims, held against its request (`./scenarios`). */
export async function scenarioProblems(r: Recording, spec: RecordingSpec | undefined): Promise<string[]> {
	return !spec || (await spec.scenario.holds(r)) ? [] : [`${r.name} does not carry its scenario: ${spec.scenario.claim}`]
}

/** The local chain, whose keys are public: what lets the key scan read the spend keys alone. */
export const chainProblems = (r: Recording): string[] =>
	r.request.core.chainId === BigInt(LOCAL_CHAIN_ID) ? [] : [`${r.name} is not of the local chain ${LOCAL_CHAIN_ID}`]

/** The digest of the S1 body the policy derives from a validity recording, or none when it refuses the request. */
async function bodyDigest(r: Recording): Promise<string | undefined> {
	if (r.method !== "signValidity") return undefined
	try {
		return validityDigestV1(await checkValidity(r.request)).toLowerCase()
	} catch {
		return undefined
	}
}

/**
 * Each settle recording among `recordings` against the validity recording its spec `settles`: the S1 its transaction
 * publishes has the digest of the body the policy derives from that recording (its anchor, link, nullifiers, note
 * hashes and exit messages), so a settle recorded from any other transaction fails.
 */
export async function settledProblems(recordings: readonly Recording[], specs: readonly RecordingSpec[]): Promise<string[]> {
	const problems: string[] = []
	for (const r of recordings) {
		const of = specs.find((s) => s.name === r.name)?.settles
		if (r.method !== "cosignSettle" || of === undefined) continue
		const s1 = recordings.find((x) => x.name === of)
		if (!s1) {
			problems.push(`${r.name} settles ${of}, which is not here`)
			continue
		}
		const found = await publishedS1(r.request)
		const published = "s1" in found ? validityDigestV1(found.s1).toLowerCase() : undefined
		const expected = await bodyDigest(s1)
		if (!published || published !== expected) problems.push(`${r.name} does not publish the S1 of ${of}`)
	}
	return problems
}

/**
 * The text a recording's file must hold: the recording parsed afresh, so no cached value a check left on it is
 * written, then serialized with a final newline.
 */
export async function canonicalText(recording: unknown): Promise<string> {
	const parsed = await RecordingSchema.parseAsync(JSON.parse(jsonStringify(recording)))
	return `${jsonStringify(parsed, true)}\n`
}

/**
 * The key scan: the file is its recording's canonical text, so nothing rides in a field the schema drops, and every
 * spend's `binder.nhkM` is a fixture account's. No other value is scanned, `asp.liveness` included: recording only on
 * the local chain (`chainProblems`), with fixture accounts, is what keeps the rest free of keys.
 */
export function keyProblems(text: string, canonical: string, r: Recording): string[] {
	const problems = text === canonical ? [] : [`${r.name} is not the canonical form of its recording`]
	if (r.method !== "signValidity") return problems
	const foreign = foreignKeys(r.request.spends.map((s) => s.binder.nhkM))
	return foreign === 0 ? problems : [...problems, `${r.name} carries ${foreign} spend key(s) of no fixture account`]
}

/** How many of `keys` are no fixture account's master nullifier-hiding key. */
export function foreignKeys(keys: readonly GrumpkinScalar[]): number {
	const allowed = fixtureNhkMs()
	return keys.filter((k) => !allowed.some((a) => a.equals(k))).length
}

/** Every problem of one fixture file `name`.json with contents `text`, its replay through the policy included. */
export async function fileProblems(name: string, text: string, specs: readonly RecordingSpec[]): Promise<string[]> {
	let r: Recording
	try {
		r = await RecordingSchema.parseAsync(JSON.parse(text))
	} catch {
		return [`${name} does not parse as a recording`]
	}
	if (r.name !== name) return [`${name} names another recording`]
	// Before any check hashes a header, which caches the hash on it.
	const canonical = `${jsonStringify(r, true)}\n`
	const hints =
		r.method === "cosignSettle"
			? (await settleHintProblems(r.request)).filter((p) => r.expect !== "refused" || p !== EXEMPT[r.rule])
			: await validityHintProblems(r.request)
	const spec = specs.find((s) => s.name === name)
	return [
		...specProblems(r, spec),
		...(await scenarioProblems(r, spec)),
		...chainProblems(r),
		...keyProblems(text, canonical, r),
		...hints.map((p) => `${name}: ${p}`),
		...(await replayProblems(r)),
	]
}
