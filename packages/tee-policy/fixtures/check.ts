/**
 * What `fixtures:check` holds a recording to, offline. Each check returns problems as text and throws nothing, so
 * one run names every problem of every file. A problem names a recording and a check, never a value from it.
 */
import { ARCHIVE_HEIGHT } from "@aztec-labs/constants"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import type { GrumpkinScalar } from "@aztec-labs/foundation/curves/grumpkin"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { MembershipWitness } from "@aztec-labs/foundation/trees"
import { publicInput } from "../src/constrained"
import { verifyBlockHeaderInArchive } from "../src/membership"
import type { ArchiveWitness, SettleRequestV2, ValidityRequestV1 } from "../src/policy-signer"
import type { SettleRefusal } from "../src/refusals"
import { checkSettle, SettleRefusedError } from "../src/settle"
import { verifyAndDecodeArchivedTxEffects, verifyAndDecodeTxEffectsAtAnchor } from "../src/verify-and-decode-tx-effects"
import { fixtureNhkMs } from "./accounts"
import { type Recording, RecordingSchema, type RecordingSpec } from "./schema"

/** Whether `check` resolves; a rejection is the problem `what`. */
async function holds(what: string, check: () => Promise<unknown>): Promise<string[]> {
	try {
		await check()
		return []
	} catch {
		return [what]
	}
}

const inArchive = (w: ArchiveWitness, root: Fr) =>
	verifyBlockHeaderInArchive(
		w.header,
		new MembershipWitness(ARCHIVE_HEIGHT, BigInt(w.header.getBlockNumber()), w.siblingPath),
		publicInput(root, "the archive root the request names"),
	)

const TX = "tx is not in archiveRoot"
const MESSAGE = "tx has no message at indexInTx"
const ANCHOR = "anchor is not in archiveRoot"
const REG = "reg.archive is not in archiveRoot"

/** The one hint problem a refused recording may have: the one its rule refuses it for. Every other hint must fold. */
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

/**
 * The recording's verdict against the policy itself: `checkSettle` must accept an accepted settle recording and
 * refuse a refused one with its rule. No `signValidity` implementation exists yet, so such a recording cannot replay.
 */
export async function replayProblems(r: Recording): Promise<string[]> {
	if (r.method === "signValidity") return [`${r.name} cannot replay: no signValidity implementation exists yet`]
	try {
		await checkSettle(r.request)
	} catch (e) {
		if (!(e instanceof SettleRefusedError)) return [`${r.name}: checkSettle failed outside its refusals`]
		if (r.expect === "accepted") return [`${r.name} expects acceptance, checkSettle refused it with ${e.code}`]
		return e.code === r.rule ? [] : [`${r.name} expects ${r.rule}, checkSettle refused it with ${e.code}`]
	}
	return r.expect === "accepted" ? [] : [`${r.name} expects ${r.rule}, checkSettle accepted it`]
}

/** Each name still pending once a token emits S1, when nothing should be. */
export function pendingProblems(pending: readonly string[], s1Emitted: boolean): string[] {
	return s1Emitted ? pending.map((n) => `${n} is still pending, but a token emits S1`) : []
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
 * the local stack, with fixture accounts, is what keeps the rest free of keys.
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
	return [
		...specProblems(
			r,
			specs.find((s) => s.name === name),
		),
		...keyProblems(text, canonical, r),
		...hints.map((p) => `${name}: ${p}`),
		...(await replayProblems(r)),
	]
}
