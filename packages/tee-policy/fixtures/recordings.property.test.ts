/**
 * The policy on the committed recordings, each a request a local stack produced, changed the ways a client can change
 * it. On a spend request (screened or ragequit), a re-split of the outputs and exit parts that keeps every label's total
 * is signed, with the body an independent derivation gives; any amount off, or part moved to another label, is refused
 * with the conservation or range code; and any change to what a spend claims of its creating transaction is refused at
 * the spend's own checks. On every recording, a single change anywhere else is refused
 * unless `ACCEPTED` allows its field for that request kind. A sweep makes fixed changes to every leaf of every
 * recording in the slow run; on a pull request, to each own field once per request kind and anchor binding, and to a
 * fiftieth of each recording's witness and hint leaves. Hex in mixed case is read as the same value or refused at its
 * field, and a decimal with a leading zero is refused at its field. A refusal is the policy's own error with a listed
 * code, or the codec's refusal to parse.
 *
 * Limits: changes are made one leaf at a time (the re-splits apart), so a change that needs two coupled leaves, such
 * as a header and the witness that proves it, is never tried; and only the request shapes the recordings have are.
 */
import { readFileSync } from "node:fs"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { computeAppNullifierHidingKey } from "@aztec-labs/stdlib/keys"
import { linkHashV1 } from "@pp/bridge-spec/aztec/link"
import { bridgeMessageKey, claimNullifier } from "@pp/bridge-spec/aztec"
import {
	labelledNoteHash,
	noteHashNonce,
	noteNullifier,
	siloedNoteHash,
	siloedNullifier,
	uniqueNoteHash,
} from "@pp/bridge-spec/aztec/notes"
import { type ValidityBodyV1, validityDigestV1 } from "@pp/bridge-spec/aztec/validity"
import { type CosignExitV2, cosignExitDigestV2, exitIdOf, l2ToL1MessageHash } from "@pp/bridge-spec/cosign"
import { tokenClaimSecretHash } from "@pp/bridge-spec/claim-secret"
import { exitContentV1, ragequitContentV1 } from "@pp/bridge-spec/encode"
import { changeCommitment } from "@pp/bridge-spec/hash"
import * as fc from "fast-check"
import { beforeAll, describe, expect, it } from "vitest"
import { propertyParams } from "../../../vitest.base"
import { PRIVATE_BALANCES_SLOT } from "../src/notes"
import type { SettleRequestV2, ValidityRequestV1 } from "../src/policy-signer"
import { SETTLE_REFUSALS, SPEND_REFUSALS, VALIDITY_REFUSALS, ValidityRefusedError } from "../src/refusals"
import { SettleRequestV2Schema, ValidityRequestV1Schema } from "../src/requests"
import { checkSettle, SettleRefusedError } from "../src/settle"
import { checkValidity } from "../src/validity"
import { publishedS1 } from "./scenarios"
import { RECORDINGS } from "./schema"
import { DECIMAL, HEX, type Leaf, leaves, nameOf, slotOf } from "./wire"

type Hex = `0x${string}`
type Kind = ValidityRequestV1["kind"] | "settle"

type Wire = Record<string, unknown>

/** One field a single change may leave signed, for the request kinds it names and, where `when` says, only then. */
type Entry = {
	field: RegExp
	kinds: readonly Kind[]
	digest: "recorded" | "new"
	why: string
	/** Whether the change to `value` is allowed on the recording `wire`; every change when absent. */
	when?: (wire: Wire, value: unknown) => boolean
}

/** Whether a spend's creating transaction is in the anchor block itself, which then binds every anchor field. */
const spendAtAnchor = (w: Wire) =>
	((w.spends ?? []) as { creation: { tx: { anchorRelation: { kind: string } } } }[]).some(
		(s) => s.creation.tx.anchorRelation.kind === "txBlockIsAnchor",
	)

/** Whether `value`, as the anchor's time, keeps the screened request's ASP record signed within its window before it. */
function inAspWindow(w: Wire, value: unknown): boolean {
	const asp = w.asp as { liveness: { signedAt: string } }
	const proof = w.proof as { aspRegistryPreimage: { constructorArgs: string[] } }
	try {
		const t = BigInt(value as string)
		const signedAt = BigInt(asp.liveness.signedAt)
		return signedAt <= t && t - signedAt <= BigInt(proof.aspRegistryPreimage.constructorArgs[4]!)
	} catch {
		return false
	}
}

const freeAnchor = (w: Wire) => !spendAtAnchor(w)

/** Whether `value`, as an exit's payee, is neither zero nor the recording's portal. */
function notZeroOrPortal(w: Wire, value: unknown): boolean {
	try {
		const payee = BigInt(value as string)
		return payee !== 0n && payee !== BigInt((w.core as { portal: string }).portal)
	} catch {
		return false
	}
}
const BOUND_ANCHOR = "S1 binds the anchor's hash, which S2 and every later spend prove into an archive L1 holds"

/** An anchor header field no check reads: free on a claims request, and on a screened one whose spends are older. */
const anchorField = (path: string): Entry[] => [
	{ field: new RegExp(`^anchor\\.${path.replaceAll(".", "\\.")}$`), kinds: ["claims"], digest: "new", why: BOUND_ANCHOR },
	{
		field: new RegExp(`^anchor\\.${path.replaceAll(".", "\\.")}$`),
		kinds: ["screened"],
		digest: "new",
		why: `${BOUND_ANCHOR}; refused where a spend's creating block is the anchor`,
		when: freeAnchor,
	},
]

/**
 * Every field a single change may leave signed, one entry per field and request kind. Each is signed with a digest an
 * independent derivation from the changed request gives: the recorded one where `digest` says so, a new one
 * otherwise. The anchor's L1→L2 root is never here: the link and every claim are proven in it.
 */
const ACCEPTED: readonly Entry[] = [
	{
		field: /^checkpointNumber$/,
		kinds: ["settle"],
		digest: "recorded",
		why: "the co-signature binds archiveRoot, and the portal checks it is archiveAt(checkpointNumber) before it pays",
	},
	{
		field: /^indexInTx$/,
		kinds: ["settle"],
		digest: "new",
		why: "another index of T carries the same message, which S1 lists as often; exitId names the index",
	},
	{
		field: /^outputs\.\d+\.randomness$/,
		kinds: ["claims", "screened", "ragequit"],
		digest: "new",
		why: "a created note's randomness is the client's, and its siloed hash carries it",
	},
	{
		field: /^outputs\.\d+\.owner$/,
		kinds: ["screened"],
		digest: "new",
		why: "a screened request pays anyone, and the output's siloed hash carries its owner",
	},
	{
		field: /^exits\.\d+\.payee$/,
		kinds: ["screened", "ragequit"],
		digest: "new",
		why: "the payee is the client's and its exit's message hash carries it; zero and the portal are refused",
		when: (w, v) => notZeroOrPortal(w, v),
	},
	{
		field: /^core\.teeRegistry$/,
		kinds: ["claims"],
		digest: "new",
		why: "S1 binds the link hash; S2 and every later spend hold it to a core whose registry proves the signer's registration",
	},
	{
		field: /^core\.teeL2Recipient$/,
		kinds: ["claims"],
		digest: "new",
		why: "S1 binds the link hash; S2 and every later spend hold it to a core whose recipient proves the signer's registration",
	},
	...[
		"globalVariables.blockNumber",
		"globalVariables.chainId",
		"globalVariables.coinbase",
		"globalVariables.feeRecipient",
		"globalVariables.gasFees.feePerDaGas",
		"globalVariables.gasFees.feePerL2Gas",
		"globalVariables.slotNumber",
		"globalVariables.version",
		"lastArchive.nextAvailableLeafIndex",
		"spongeBlobHash",
		"state.l1ToL2MessageTree.nextAvailableLeafIndex",
		"state.partial.noteHashTree.root",
		"state.partial.noteHashTree.nextAvailableLeafIndex",
		"state.partial.nullifierTree.root",
		"state.partial.nullifierTree.nextAvailableLeafIndex",
		"state.partial.publicDataTree.root",
		"state.partial.publicDataTree.nextAvailableLeafIndex",
		"totalFees",
		"totalManaUsed",
		"txEffectsTreeRoot",
	].flatMap(anchorField),
	{
		field: /^anchor\.lastArchive\.root$/,
		kinds: ["claims"],
		digest: "new",
		why: `${BOUND_ANCHOR}; a claims request has no spend proven in its archive`,
	},
	{
		field: /^anchor\.globalVariables\.timestamp$/,
		kinds: ["claims"],
		digest: "new",
		why: `${BOUND_ANCHOR}; no claims check reads the anchor's time`,
	},
	{
		field: /^anchor\.globalVariables\.timestamp$/,
		kinds: ["screened"],
		digest: "new",
		why: `${BOUND_ANCHOR}; only inside the ASP record's window, and not where a spend's creating block is the anchor`,
		when: (w, v) => freeAnchor(w) && inAspWindow(w, v),
	},
]

const U128 = 2n ** 128n - 1n
const VALIDITY_CODES = new Set<string>(VALIDITY_REFUSALS)
const SETTLE_CODES = new Set<string>(SETTLE_REFUSALS)
const SPEND_CODES = new Set<string>(["unparsed", ...SPEND_REFUSALS])
/** The names a `kind` leaf takes anywhere in a request. */
const NAMES = ["claims", "screened", "ragequit", "txBlockIsAnchor", "txBlockIsAncestorOfAnchor", "masterNhk"]

type Recorded = {
	name: string
	kind: Kind
	wire: Wire
	digest: Hex
	leaves: Leaf[]
	/** Leaves grouped by path with list indices and witness siblings folded, so each shape is drawn alike. */
	shapes: Leaf[][]
}

type Verdict =
	| { refused: string }
	| { signed: Hex; validity: ValidityRequestV1; body: ValidityBodyV1 }
	| { signed: Hex; settle: SettleRequestV2 }

/**
 * What the policy makes of `wire`: the codec's refusal (`unparsed`), the policy's refusal code, or the digest it signs.
 * The codec's refusal includes whatever it throws, as the enclave reads it: every throw out of its parse is
 * REQUEST_MALFORMED. Any other error, or a code its list does not hold, is rethrown.
 */
async function verdict(kind: Kind, wire: unknown): Promise<Verdict> {
	if (kind !== "settle") {
		const parsed = await ValidityRequestV1Schema.safeParseAsync(wire).catch(() => undefined)
		if (!parsed?.success) return { refused: "unparsed" }
		try {
			const body = await checkValidity(parsed.data)
			return { signed: validityDigestV1(body).toLowerCase() as Hex, validity: parsed.data, body }
		} catch (e) {
			if (e instanceof ValidityRefusedError && VALIDITY_CODES.has(e.code)) return { refused: e.code }
			throw e
		}
	}
	const parsed = await SettleRequestV2Schema.safeParseAsync(wire).catch(() => undefined)
	if (!parsed?.success) return { refused: "unparsed" }
	try {
		return { signed: cosignExitDigestV2(await checkSettle(parsed.data)).toLowerCase() as Hex, settle: parsed.data }
	} catch (e) {
		if (e instanceof SettleRefusedError && SETTLE_CODES.has(e.code)) return { refused: e.code }
		throw e
	}
}

/** The paths at which the codec refuses `wire`; none when it parses. */
async function codecRefusals(kind: Kind, wire: unknown): Promise<(string | number)[][]> {
	const parsed = await (kind === "settle" ? SettleRequestV2Schema : ValidityRequestV1Schema).safeParseAsync(wire)
	return parsed.success ? [] : parsed.error.issues.map((i) => i.path.map((p) => (typeof p === "symbol" ? String(p) : p)))
}

const word = (v: bigint) => new Fr(v).toString() as Hex

/** The nullifier the hub pushes when it consumes the message `c` names, siloed by the hub. */
async function claimedNullifier(q: ValidityRequestV1, c: ValidityRequestV1["claims"][number]): Promise<Hex> {
	const { portal, chainId, hub, rollupVersion } = q.core
	const event = {
		nullifier: c.nullifier.toBigInt(),
		changeCommitment: changeCommitment(c.changePrecommitment.toBigInt(), c.label.toBigInt()),
		amount: c.amount,
		leafIndex: c.message.leafIndex,
	}
	const secretHash = (await tokenClaimSecretHash(c.salt, c.recipient)).toBigInt()
	const key = await bridgeMessageKey({ portal, chainId: Number(chainId), hub, rollupVersion }, event, secretHash)
	const inner = await claimNullifier(hub, key, c.salt.toBigInt(), c.recipient.toString())
	return word(await siloedNullifier({ contract: inner.contractAddress, nullifier: inner.nullifier.toBigInt() }))
}

/** A spent note's nullifier under its owner's key, over the unique hash its creating transaction holds it at. */
async function spentNullifier(token: AztecAddress, s: ValidityRequestV1["spends"][number]): Promise<Hex> {
	const note = { owner: s.owner.address, label: s.label.toBigInt(), value: s.value, randomness: s.randomness.toBigInt() }
	const siloed = await siloedNoteHash({
		contract: token,
		noteHash: await labelledNoteHash({ ...note, storageSlot: PRIVATE_BALANCES_SLOT }),
	})
	const { noteHashes, nullifiers } = s.creation.tx.txEffectsHints.txEffect
	const nhkApp = (await computeAppNullifierHidingKey(s.binder.nhkM, token)).toBigInt()
	for (const [noteIndex, held] of noteHashes.entries()) {
		const noteNonce = await noteHashNonce({ firstNullifier: nullifiers[0]!.toBigInt(), noteIndex })
		const unique = await uniqueNoteHash({ noteNonce, siloedNoteHash: siloed })
		if (unique === held.toBigInt())
			return word(await siloedNullifier({ contract: token, nullifier: await noteNullifier({ uniqueNoteHash: unique, nhkApp }) }))
	}
	throw new Error("the creating transaction holds no such note")
}

/**
 * The S1 body for `q`, from the spec's hashes and none of the policy's code: the link, the anchor, each claim's or
 * spend's nullifier, each output's siloed hash and each exit's message.
 */
async function derivedBody(q: ValidityRequestV1): Promise<ValidityBodyV1> {
	const token = AztecAddress.fromStringUnsafe(q.core.token)
	const siloed = async (o: ValidityRequestV1["outputs"][number]) => {
		const note = { owner: o.owner, label: o.label.toBigInt(), value: o.value, randomness: o.randomness.toBigInt() }
		return word(
			await siloedNoteHash({ contract: token, noteHash: await labelledNoteHash({ ...note, storageSlot: PRIVATE_BALANCES_SLOT }) }),
		)
	}
	const message = (e: ValidityRequestV1["exits"][number]) => {
		const amount = e.parts.reduce((sum, p) => sum + p.amount, 0n)
		const content =
			e.kind === "ragequit"
				? ragequitContentV1({ payee: e.payee, amount, label: e.parts[0]!.label.toBigInt() })
				: exitContentV1({ payee: e.payee, amount })
		const { hub, rollupVersion, portal, chainId } = q.core
		return l2ToL1MessageHash({ hub, rollupVersion, portal, chainId, content })
	}
	return {
		kind: q.kind,
		linkHash: linkHashV1(q.core),
		anchorBlockHash: (await q.anchor.hash()).toString() as Hex,
		requiredNullifiers: await Promise.all(
			q.kind === "claims" ? q.claims.map((c) => claimedNullifier(q, c)) : q.spends.map((s) => spentNullifier(token, s)),
		),
		siloedNoteHashes: await Promise.all(q.outputs.map(siloed)),
		exitMessageHashes: q.exits.map(message),
	}
}

/** The co-signature's fields for `q`, read from its hints as the codec parsed them. */
function derivedCosign(q: SettleRequestV2): CosignExitV2 {
	const effect = q.tx.txEffectsHints.txEffect
	return {
		teeRegistry: q.core.teeRegistry,
		archiveRoot: Fr.fromHexString(q.archiveRoot).toString() as Hex,
		messageHash: effect.l2ToL1Msgs[q.indexInTx]!.toString() as Hex,
		exitId: exitIdOf(effect.txHash.toString() as Hex, q.indexInTx),
	}
}

async function derivedDigest(v: Exclude<Verdict, { refused: string }>): Promise<Hex> {
	if ("settle" in v) return cosignExitDigestV2(derivedCosign(v.settle)).toLowerCase() as Hex
	return validityDigestV1(await derivedBody(v.validity)).toLowerCase() as Hex
}

// --- changes ------------------------------------------------------------------------------------------------------

const hexOf = (digits: number, n: bigint) => `0x${n.toString(16).padStart(digits, "0")}`
const wordAt = (v: string, leaf: Leaf) => Buffer.from(v, "base64").subarray(leaf.word! * 32, leaf.word! * 32 + 32)

/** Whether `c` is `v`'s own value at `leaf`, so setting it changes nothing. */
function sameValue(v: unknown, leaf: Leaf, c: unknown): boolean {
	if (leaf.word !== undefined) return wordAt(v as string, leaf).equals(c as Uint8Array)
	const numeric = (x: unknown) => typeof x === "string" && (HEX.test(x) || DECIMAL.test(x))
	return numeric(v) && numeric(c) ? BigInt(v as string) === BigInt(c as string) : v === c
}

/** The smallest change to `v` at `leaf`: one more, or its low bit flipped. */
function nudge(v: unknown, leaf: Leaf): unknown {
	if (typeof v === "number") return v + 1
	if (leaf.word !== undefined) return Uint8Array.from(wordAt(v as string, leaf), (b, j) => (j === 31 ? b ^ 1 : b))
	if (typeof v === "string" && DECIMAL.test(v)) return String(BigInt(v) + 1n)
	if (typeof v === "string" && HEX.test(v)) return hexOf(v.length - 2, BigInt(v) ^ 1n)
	return v
}

/** The fixed changes the sweep makes at `leaf`: the nudge, the top bit flipped, zero; never `v` itself. */
function fixedChanges(v: unknown, leaf: Leaf): unknown[] {
	let all: unknown[] = [nudge(v, leaf)]
	if (typeof v === "number") all = [v + 1, 0, -1]
	else if (leaf.word !== undefined)
		all.push(
			Uint8Array.from(wordAt(v as string, leaf), (b, j) => (j === 0 ? b ^ 0x80 : b)),
			new Uint8Array(32),
		)
	else if (leaf.path.at(-1) === "kind") all = NAMES
	else if (typeof v === "string" && DECIMAL.test(v)) all.push("0", String(2n ** 64n))
	else if (typeof v === "string" && HEX.test(v))
		all.push(hexOf(v.length - 2, BigInt(v) ^ (1n << BigInt((v.length - 2) * 4 - 1))), hexOf(v.length - 2, 0n))
	return all.filter((c) => !sameValue(v, leaf, c))
}

/** Another value of `v`'s wire kind: a bit flipped at either end, zero, or anything of that kind; never `v` itself. */
function changeOf(v: unknown, leaf: Leaf): fc.Arbitrary<unknown> {
	let arb: fc.Arbitrary<unknown>
	if (typeof v === "number") arb = fc.oneof(fc.constantFrom(v + 1, v - 1, 0), fc.integer({ min: -1, max: 2 ** 32 }))
	else if (typeof v === "boolean") arb = fc.constant(!v)
	else if (typeof v !== "string") arb = fc.constant(v)
	else if (leaf.word !== undefined) {
		const w = wordAt(v, leaf)
		const flip = (i: number, bit: number) => Uint8Array.from(w, (b, j) => (j === i ? b ^ bit : b))
		arb = fc.oneof(fc.constantFrom(flip(31, 1), flip(0, 0x10), new Uint8Array(32)), fc.uint8Array({ minLength: 32, maxLength: 32 }))
	} else if (leaf.path.at(-1) === "kind") arb = fc.constantFrom(...NAMES)
	else if (DECIMAL.test(v)) {
		const n = BigInt(v)
		arb = fc.oneof(fc.constantFrom(n + 1n, n === 0n ? 2n : n - 1n, 0n), fc.bigInt({ min: 0n, max: 2n ** 256n })).map(String)
	} else if (HEX.test(v)) {
		const digits = v.length - 2
		const n = BigInt(v)
		const top = 1n << BigInt(digits * 4 - 1)
		const any = fc.bigInt({ min: 0n, max: (1n << BigInt(digits * 4)) - 1n })
		arb = fc.oneof(fc.constantFrom(n ^ 1n, n ^ top, 0n), any).map((x) => hexOf(digits, x))
	} else arb = fc.constant(v)
	return arb.filter((c) => !sameValue(v, leaf, c))
}

function apply(wire: unknown, leaf: Leaf, value: unknown): void {
	const slot = slotOf(wire, leaf.path)
	if (leaf.word === undefined) {
		slot.set(value)
		return
	}
	const bytes = Buffer.from(slot.value as string, "base64")
	bytes.set(value as Uint8Array, leaf.word * 32)
	slot.set(bytes.toString("base64"))
}

function changed(wire: unknown, edits: readonly { leaf: Leaf; value: unknown }[]): unknown {
	const copy = structuredClone(wire)
	for (const { leaf, value } of edits) apply(copy, leaf, value)
	return copy
}

const shapeOf = (leaf: Leaf) =>
	nameOf(leaf)
		.replace(/\.\d+(?=\.|#|$)/g, ".N")
		.replace(/#[1-9]\d*$/, "#sibling")

function shapesOf(all: Leaf[]): Leaf[][] {
	const by = new Map<string, Leaf[]>()
	for (const leaf of all) by.set(shapeOf(leaf), [...(by.get(shapeOf(leaf)) ?? []), leaf])
	return [...by.values()]
}

/** A random single change to `r`: a shape drawn alike, then one of its leaves. */
const singleChange = (r: Recorded) =>
	fc
		.constantFrom(...r.shapes)
		.chain((shape) => fc.constantFrom(...shape))
		.chain((leaf) => changeOf(slotOf(r.wire, leaf.path).value, leaf).map((value) => ({ leaf, value })))

/** The entry that allows setting `field` of `r` to `value`, if one does. */
const allowed = (r: Recorded, field: string, value: unknown) =>
	ACCEPTED.find((a) => a.kinds.includes(r.kind) && a.field.test(field) && (a.when?.(r.wire, value) ?? true))

/** What is wrong with a signed single change, if anything: no entry allows it, or its digest is not the one it must be. */
async function problemOf(r: Recorded, leaf: Leaf, value: unknown, v: Exclude<Verdict, { refused: string }>): Promise<string | undefined> {
	const field = nameOf(leaf)
	const entry = allowed(r, field, value)
	if (!entry) return `${r.name}: ${field} is signed, and ACCEPTED allows no such change for a ${r.kind} request`
	if (v.signed !== (await derivedDigest(v))) return `${r.name}: ${field}'s digest is not the derivation's`
	if ((v.signed === r.digest) !== (entry.digest === "recorded")) return `${r.name}: ${field}'s digest is not the ${entry.digest} one`
	return undefined
}

async function holdSigned(r: Recorded, leaf: Leaf, value: unknown, v: Exclude<Verdict, { refused: string }>): Promise<void> {
	expect(await problemOf(r, leaf, value, v)).toBeUndefined()
}

/** Whether a nudge `entry` allows, to a leaf it names in one of `recs`, is signed; the first one signed is held to it. */
async function signsSome(recs: readonly Recorded[], entry: Entry): Promise<boolean> {
	for (const r of recs) {
		for (const leaf of r.leaves.filter((l) => entry.field.test(nameOf(l)))) {
			const value = nudge(slotOf(r.wire, leaf.path).value, leaf)
			if (entry.when && !entry.when(r.wire, value)) continue
			const v = await verdict(r.kind, changed(r.wire, [{ leaf, value }]))
			if ("refused" in v) continue
			await holdSigned(r, leaf, value, v)
			return true
		}
	}
	return false
}

/** Makes each fixed change to each leaf of `r` that `take` picks; returns every signed one `ACCEPTED` does not allow. */
async function sweepLeaves(r: Recorded, take: (leaf: Leaf, i: number) => boolean): Promise<string[]> {
	const problems = new Set<string>()
	for (const [i, leaf] of r.leaves.entries()) {
		if (!take(leaf, i)) continue
		for (const value of fixedChanges(slotOf(r.wire, leaf.path).value, leaf)) {
			const v = await verdict(r.kind, changed(r.wire, [{ leaf, value }]))
			const problem = "refused" in v ? undefined : await problemOf(r, leaf, value, v)
			if (problem) problems.add(problem)
		}
	}
	return [...problems]
}

/** A request's own fields, as against its witnesses and hints: a pull request sweeps every one of them. */
const OWN: Record<"validity" | "settle", ReadonlySet<string>> = {
	validity: new Set(["core", "kind", "anchor", "outputs", "exits"]),
	settle: new Set(["core", "checkpointNumber", "archiveRoot", "indexInTx"]),
}
const ownField = (r: Recorded, leaf: Leaf) => OWN[r.kind === "settle" ? "settle" : "validity"].has(String(leaf.path[0]))

/** The slow run's `FC_RUNS_SCALE`, which `propertyParams` also reads: 1 on a pull request. */
const SCALE = Number(process.env.FC_RUNS_SCALE || "1")

// --- outputs and exit parts -----------------------------------------------------------------------------------------

/** An output's value or an exit part's amount, with its label and, for a part, its exit. */
type Flow = { path: (string | number)[]; label: bigint; value: bigint; exit?: number }

function flowsOf(wire: unknown): Flow[] {
	const q = wire as { outputs: { label: string; value: string }[]; exits: { parts: { label: string; amount: string }[] }[] }
	const outs = q.outputs.map((o, i): Flow => ({ path: ["outputs", i, "value"], label: BigInt(o.label), value: BigInt(o.value) }))
	const parts = q.exits.flatMap((e, i) =>
		e.parts.map(
			(p, k): Flow => ({ path: ["exits", i, "parts", k, "amount"], label: BigInt(p.label), value: BigInt(p.amount), exit: i }),
		),
	)
	return [...outs, ...parts]
}

/** `total` cut into `n` amounts of at least 1, at random points. */
function cut(total: bigint, n: number): fc.Arbitrary<bigint[]> {
	if (n === 1) return fc.constant([total])
	return fc.uniqueArray(fc.bigInt({ min: 1n, max: total - 1n }), { minLength: n - 1, maxLength: n - 1 }).map((cuts) => {
		const edges = [0n, ...cuts.sort((a, b) => (a < b ? -1 : 1)), total]
		return edges.slice(1).map((e, i) => e - edges[i]!)
	})
}

/** The flows of `wire` with each label's total re-cut across that label's flows. */
function resplit(wire: unknown): fc.Arbitrary<Flow[]> {
	const flows = flowsOf(wire)
	const labels = [...new Set(flows.map((f) => f.label))]
	const groups = labels.map((l) => flows.filter((f) => f.label === l))
	return fc
		.tuple(
			...groups.map((g) =>
				cut(
					g.reduce((s, f) => s + f.value, 0n),
					g.length,
				),
			),
		)
		.map((amounts) => groups.flatMap((g, i) => g.map((f, k) => ({ ...f, value: amounts[i]![k]! }))))
}

function withFlows(wire: unknown, flows: readonly Flow[]): unknown {
	const copy = structuredClone(wire)
	for (const f of flows) {
		slotOf(copy, f.path).set(String(f.value))
		slotOf(copy, [...f.path.slice(0, -1), "label"]).set(hexOf(64, f.label))
	}
	return copy
}

/** One flow off: its amount anywhere else, or its label another one. */
type Off = { at: number; value?: bigint; label?: bigint }

const offOf = (flows: readonly Flow[]): fc.Arbitrary<Off> => {
	const others = [...new Set(flows.map((f) => f.label))]
	return fc.nat({ max: flows.length - 1 }).chain((at) => {
		const f = flows[at]!
		const value = fc
			.oneof(fc.constantFrom(f.value + 1n, f.value - 1n, 0n, -1n, U128, U128 + 1n), fc.bigInt({ min: -(2n ** 64n), max: 2n ** 200n }))
			.filter((v) => v !== f.value)
		const label = fc
			.oneof(fc.constantFrom(...others, 0n, Fr.MODULUS - 1n, Fr.MODULUS), fc.bigInt({ min: 1n, max: Fr.MODULUS - 1n }))
			.filter((l) => l !== f.label)
		return fc.oneof(
			value.map((v): Off => ({ at, value: v })),
			label.map((l): Off => ({ at, label: l })),
		)
	})
}

/** The refusal an off flow must get, checking in conservation's order: codec, label range, value range, balance. */
function expectedOff(flows: readonly Flow[], off: Off): string {
	if (off.label !== undefined) return off.label >= Fr.MODULUS ? "unparsed" : off.label === 0n ? "S1_LABEL_RANGE" : "S1_UNBALANCED"
	const v = off.value!
	if (v < 0n) return "unparsed"
	if (v === 0n || v > U128) return "S1_VALUE_RANGE"
	const exit = flows[off.at]!.exit
	const sum = flows.filter((f, i) => exit !== undefined && f.exit === exit && i !== off.at).reduce((s, f) => s + f.value, v)
	return sum > U128 ? "S1_VALUE_RANGE" : "S1_UNBALANCED"
}

// --- spends --------------------------------------------------------------------------------------------------------

/** What a spend claims of its creating transaction, in the parts a client could lie about. */
const SPEND_PARTS: Record<string, (rest: string) => boolean> = {
	amount: (r) => r === "value",
	label: (r) => r === "label",
	randomness: (r) => r === "randomness",
	owner: (r) => r === "owner",
	binder: (r) => r.startsWith("binder."),
	position: (r) => r.endsWith("leafIndex") || r.endsWith("#0"),
	sibling: (r) => /(siblingPath\.\d+|#[1-9]\d*)$/.test(r),
	effect: (r) => r.startsWith("creation.tx.txEffectsHints.txEffect."),
	header: (r) => /creation\..*(header|txBlockHeader|anchorRelation\.kind)/i.test(r) && !r.endsWith("#0"),
}

const spendLeaves = (r: Recorded) => r.leaves.filter((l) => l.path[0] === "spends")
const restOf = (l: Leaf) => nameOf(l).replace(/^spends\.\d+\./, "")

function spendParts(r: Recorded): Leaf[][] {
	return Object.values(SPEND_PARTS)
		.map((is) => spendLeaves(r).filter((l) => is(restOf(l))))
		.filter((g) => g.length > 0)
}

// --- spellings ---------------------------------------------------------------------------------------------------

const textAt = (r: Recorded, leaf: Leaf) => slotOf(r.wire, leaf.path).value as string
const textLeaves = (r: Recorded, form: RegExp) =>
	r.leaves.filter((l) => l.word === undefined && typeof slotOf(r.wire, l.path).value === "string" && form.test(textAt(r, l)))

/** `v` with its hex letters alternately upper and lower case, from the first; `v` itself when it has no letter. */
function mixedCase(v: string): string {
	let n = 0
	return `0x${v.slice(2).replace(/[a-f]/gi, (c) => (n++ % 2 ? c.toLowerCase() : c.toUpperCase()))}`
}

/**
 * Whether the codec refuses `r` with `value` at `leaf`. A refusal must name the leaf or an object that holds it: the
 * codec reads a block header whole, so it names the header.
 */
async function codecRefuses(r: Recorded, leaf: Leaf, value: string): Promise<boolean> {
	const paths = await codecRefusals(r.kind, changed(r.wire, [{ leaf, value }]))
	const holds = (p: (string | number)[]) => p.length > 0 && p.every((k, i) => leaf.path[i] === k)
	if (paths.length > 0) expect(paths.every(holds), `${r.name}: ${nameOf(leaf)} as ${value} is refused elsewhere`).toBe(true)
	return paths.length > 0
}

/**
 * The changes that write `r`'s hex in mixed case and that the codec reads, and how many hex leaves changed. A pull
 * request asks the codec once for each accepted shape, since the signed request carries every leaf it reads; it asks
 * for every leaf the codec refuses, and the slow run asks for every leaf.
 */
async function mixedCaseRead(r: Recorded, accepted: Set<string>) {
	const read: { leaf: Leaf; value: string }[] = []
	let changes = 0
	for (const leaf of textLeaves(r, HEX)) {
		const value = mixedCase(textAt(r, leaf))
		if (value === textAt(r, leaf)) continue
		changes++
		const shape = `${r.kind === "settle"} ${shapeOf(leaf)}`
		if ((SCALE < 10 && accepted.has(shape)) || !(await codecRefuses(r, leaf, value))) {
			accepted.add(shape)
			read.push({ leaf, value })
		}
	}
	return { read, changes }
}

// --- the suite -----------------------------------------------------------------------------------------------------

const FILES = RECORDINGS.map((s) => s.name)
const kindOf = (wire: unknown, method: string): Kind =>
	method === "cosignSettle" ? "settle" : ((wire as { kind: ValidityRequestV1["kind"] }).kind as Kind)

describe("the policy on its recordings", () => {
	const recs: Recorded[] = []
	beforeAll(async () => {
		for (const name of FILES) {
			const raw = JSON.parse(readFileSync(new URL(`./${name}.json`, import.meta.url), "utf8"))
			const kind = kindOf(raw.request, raw.method)
			const v = await verdict(kind, raw.request)
			if ("refused" in v) throw new Error(`${name} is refused with ${v.refused}`)
			const all = leaves(raw.request, [], new Set(["kind"]))
			recs.push({
				name,
				kind,
				wire: raw.request,
				digest: v.signed,
				leaves: all,
				shapes: shapesOf(all),
			})
		}
	}, 60_000)
	const of = (kinds: readonly Kind[]) => recs.filter((r) => kinds.includes(r.kind))

	it("derives every recording's signed digest from its request, and each settled S1 is the one its transaction published", async () => {
		for (const r of recs) {
			const v = await verdict(r.kind, r.wire)
			expect(await derivedDigest(v as Exclude<Verdict, { refused: string }>), r.name).toBe(r.digest)
		}
		for (const s of RECORDINGS.filter((x) => x.settles)) {
			const settle = (await verdict("settle", recs.find((r) => r.name === s.name)!.wire)) as { settle: SettleRequestV2 }
			const found = await publishedS1(settle.settle)
			if (!("s1" in found)) throw new Error(`${s.name} publishes no S1`)
			expect(validityDigestV1(found.s1).toLowerCase(), s.name).toBe(recs.find((r) => r.name === s.settles)!.digest)
		}
	}, 60_000)

	it("signs a change to each field ACCEPTED allows, for each kind it names, so no entry goes stale", async () => {
		for (const entry of ACCEPTED)
			for (const kind of entry.kinds)
				expect(await signsSome(of([kind]), entry), `a ${kind} request signs a change to ${entry.field}`).toBe(true)
	}, 180_000)

	it("puts every leaf under a spend in exactly one of the parts the spend test draws from, none of them empty", () => {
		const spending = of(["screened", "ragequit"])
		for (const r of spending)
			for (const l of spendLeaves(r))
				expect(
					Object.entries(SPEND_PARTS)
						.filter(([, is]) => is(restOf(l)))
						.map(([part]) => part),
					`${r.name}: ${nameOf(l)} is in one part`,
				).toHaveLength(1)
		for (const [part, is] of Object.entries(SPEND_PARTS))
			expect(
				spending.some((r) => spendLeaves(r).some((l) => is(restOf(l)))),
				`${part} has leaves`,
			).toBe(true)
	})

	const keeps = "signs every re-split that keeps each label's total, with the derivation's digest"
	const keepRuns = propertyParams(import.meta.url, keeps, 100, 60_000)
	it(
		keeps,
		async () => {
			const arb = fc.constantFrom(...of(["screened", "ragequit"])).chain((r) => resplit(r.wire).map((flows) => ({ r, flows })))
			await fc.assert(
				fc.asyncProperty(arb, async ({ r, flows }) => {
					const v = await verdict(r.kind, withFlows(r.wire, flows))
					expect(v, `${r.name}: a balanced re-split is signed`).toHaveProperty("signed")
					const s = v as Exclude<Verdict, { refused: string }>
					expect(s.signed, `${r.name}: the re-split's digest is the derivation's`).toBe(await derivedDigest(s))
				}),
				keepRuns.fc,
			)
		},
		keepRuns.testTimeout,
	)

	const off = "refuses a re-split with any amount off or any part moved, with the conservation or range code"
	const offRuns = propertyParams(import.meta.url, off, 150, 60_000)
	it(
		off,
		async () => {
			// An exit's parts may each be in range while their sum, which the message carries, is not.
			const pair = recs.find((r) => r.name === "s1-exit-private-pair")!
			const flows = flowsOf(pair.wire)
			const at = flows.findIndex((f) => f.exit === 0)
			expect(expectedOff(flows, { at, value: U128 })).toBe("S1_VALUE_RANGE")
			const over = flows.map((f, i) => (i === at ? { ...f, value: U128 } : f))
			expect(await verdict(pair.kind, withFlows(pair.wire, over))).toEqual({ refused: "S1_VALUE_RANGE" })
			const arb = fc
				.constantFrom(...of(["screened", "ragequit"]))
				.chain((r) => resplit(r.wire).chain((flows) => offOf(flows).map((o) => ({ r, flows, o }))))
			await fc.assert(
				fc.asyncProperty(arb, async ({ r, flows, o }) => {
					const moved = flows.map((f, i) => (i === o.at ? { ...f, value: o.value ?? f.value, label: o.label ?? f.label } : f))
					const v = await verdict(r.kind, withFlows(r.wire, moved))
					expect(v, `${r.name}: flow ${o.at} off by ${o.value ?? `label ${o.label}`}`).toEqual({ refused: expectedOff(flows, o) })
				}),
				offRuns.fc,
			)
		},
		offRuns.testTimeout,
	)

	const spend = "refuses any change to what a spend claims of its creating transaction, at the spend's own checks"
	const spendRuns = propertyParams(import.meta.url, spend, 150, 60_000)
	it(
		spend,
		async () => {
			const arb = fc
				.constantFrom(...of(["screened", "ragequit"]))
				.chain((r) => fc.constantFrom(...spendParts(r)).map((part) => ({ r, part })))
				.chain(({ r, part }) =>
					fc
						.constantFrom(...part)
						.chain((leaf) => changeOf(slotOf(r.wire, leaf.path).value, leaf).map((value) => ({ r, leaf, value }))),
				)
			// A codec refusal passes a draw, so the run must also hold draws the spend's own checks refuse.
			let reached = 0
			await fc.assert(
				fc.asyncProperty(arb, async ({ r, leaf, value }) => {
					const v = await verdict(r.kind, changed(r.wire, [{ leaf, value }]))
					expect("refused" in v && SPEND_CODES.has(v.refused), `${r.name}: ${nameOf(leaf)} gives ${JSON.stringify(v)}`).toBe(true)
					if ("refused" in v && v.refused !== "unparsed") reached++
				}),
				spendRuns.fc,
			)
			expect(reached, "draws refused at the spend's own checks").toBeGreaterThan(0)
		},
		spendRuns.testTimeout,
	)

	const single = "refuses any single change ACCEPTED does not allow; an allowed one that is signed carries the derivation's digest"
	const singleRuns = propertyParams(import.meta.url, single, 300, 90_000)
	it(
		single,
		async () => {
			const arb = fc.constantFrom(...recs).chain((r) => singleChange(r).map((c) => ({ r, ...c })))
			await fc.assert(
				fc.asyncProperty(arb, async ({ r, leaf, value }) => {
					const v = await verdict(r.kind, changed(r.wire, [{ leaf, value }]))
					if (!("refused" in v)) await holdSigned(r, leaf, value, v)
				}),
				singleRuns.fc,
			)
		},
		singleRuns.testTimeout,
	)

	// A pull request sweeps each own field on the first recording of its kind and anchor binding that has it, and every
	// fiftieth witness or hint leaf from an offset of each recording's own; the slow run's tenfold scale sweeps every leaf.
	const stride = SCALE >= 10 ? 1 : 50
	it(
		"refuses every fixed change ACCEPTED does not allow, to the request's own fields and its witnesses and hints",
		async () => {
			const problems: string[] = []
			const seen = new Set<string>()
			const firstOwn = (r: Recorded, leaf: Leaf) => {
				const key = `${r.kind} ${spendAtAnchor(r.wire)} ${nameOf(leaf)}`
				if (seen.has(key)) return false
				seen.add(key)
				return true
			}
			for (const [k, r] of recs.entries())
				problems.push(
					...(await sweepLeaves(
						r,
						(leaf, i) => stride === 1 || (ownField(r, leaf) ? firstOwn(r, leaf) : (i + k) % stride === 0),
					)),
				)
			expect(problems).toEqual([])
		},
		(stride === 1 ? 30 : 5) * 60_000,
	)

	it("reads hex in mixed case as the same value or refuses it at that field, and refuses a decimal with a leading zero at that field", async () => {
		const accepted = new Set<string>()
		const tried = new Map<Kind, { hex: number; decimal: number }>()
		for (const r of recs) {
			const count = tried.get(r.kind) ?? { hex: 0, decimal: 0 }
			tried.set(r.kind, count)
			const { read, changes } = await mixedCaseRead(r, accepted)
			count.hex += changes
			expect(await verdict(r.kind, changed(r.wire, read)), `${r.name} in mixed case`).toMatchObject({ signed: r.digest })
			for (const leaf of textLeaves(r, DECIMAL)) {
				count.decimal++
				expect(await codecRefuses(r, leaf, `0${textAt(r, leaf)}`), `${r.name}: ${nameOf(leaf)} with a leading zero`).toBe(true)
			}
		}
		for (const kind of ["claims", "screened", "ragequit", "settle"] as const)
			expect(
				Math.min(tried.get(kind)?.hex ?? 0, tried.get(kind)?.decimal ?? 0),
				`${kind}: hex changed and decimals tried`,
			).toBeGreaterThan(0)
	}, 120_000)

	const many =
		"answers two to four changes at once with a signature, the codec's refusal or the policy's own coded one, never another error"
	const manyRuns = propertyParams(import.meta.url, many, 100, 60_000)
	it(
		many,
		async () => {
			const arb = fc
				.constantFrom(...recs)
				.chain((r) =>
					fc
						.uniqueArray(singleChange(r), { minLength: 2, maxLength: 4, selector: (c) => nameOf(c.leaf) })
						.map((edits) => ({ r, edits })),
				)
			await fc.assert(
				fc.asyncProperty(arb, async ({ r, edits }) => {
					await verdict(r.kind, changed(r.wire, edits))
				}),
				manyRuns.fc,
			)
		},
		manyRuns.testTimeout,
	)
})
