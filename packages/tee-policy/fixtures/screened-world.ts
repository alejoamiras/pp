/**
 * A synthetic screened request on `spendChain`'s chain: a transfer from one label or two, a one-part exit or a pair
 * exit of fixture account 0's notes, with a record the deployment's ASP key signed shortly before the anchor and each spent label's path to that
 * record's root.
 */
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { computeAppNullifierHidingKey } from "@aztec-labs/stdlib/keys"
import { aspLeaf, buildLeanImt, combinedPath, combineRoots, exitContentV1, l2ToL1MessageHash, POOL_SIDE } from "@pp/bridge-spec"
import { linkHashV1 } from "@pp/bridge-spec/aztec"
import { type AspRecordBindingV1, type AspRecordV1, aspRecordDigestV1 } from "@pp/bridge-spec/aztec/asp-record"
import { noteNullifier, siloedNullifier } from "@pp/bridge-spec/aztec/notes"
import type { AspMembership, CreatedNote, ExitEntry, SpentNote, ValidityRequestV1 } from "../src/policy-signer"
import { SCREENED_TOKEN_CLASSES } from "../src/screened"
import { ASP_KEY, type Classes } from "./claims-world"
import { accountAddress, clientSiloedNote, type RagequitChange, type SpendChain, secondNote, spendChain } from "./ragequit-world"

type Hex = `0x${string}`

/** The second label a pair exit or a two-label transfer spends, from a second note of the same owner. */
export const SECOND_LABEL = 0x2abe1n
const AMOUNT = 25n
const SECOND_AMOUNT = 10n
const PAYEE: Hex = "0x00000000000000000000000000000000000000bb"
const BIRTH = buildLeanImt([11n, 12n].map(aspLeaf))

/** What a test changes in the world before the request is built from it; everything else is the one coherent default. */
export type ScreenedChange = RagequitChange & {
	/**
	 * A transfer of `AMOUNT` to fixture account 1 by default, and a two-label one `AMOUNT` and `SECOND_AMOUNT` of two
	 * labels; a one-part exit pays `AMOUNT` of the world's label, and a pair exit `AMOUNT` and `SECOND_AMOUNT` of two.
	 */
	shape?: "transfer" | "labelsTransfer" | "oneExit" | "pairExit"
	/** The record's pool list; the world's labels between two others by default. */
	pool?: bigint[]
	/** Seconds from the record's signing to the anchor; 60 by default. */
	signedBefore?: bigint
}

/** `label`'s path to `root`'s tree: its pool leaf's path, then the birth list's root. */
function member(pool: ReturnType<typeof buildLeanImt>, labels: readonly bigint[], label: bigint): AspMembership {
	const path = combinedPath(pool.path(labels.indexOf(label)), POOL_SIDE, BIRTH.root)
	return { label: new Fr(label), path: { index: path.index, depth: path.depth, siblings: path.siblings.map((s) => new Fr(s)) } }
}

/** The record the ASP key signs `signedBefore` seconds before the anchor, over lists that hold `pool`, and its binding. */
function signedRecord(c: SpendChain, pool: readonly bigint[], signedBefore: bigint) {
	const tree = buildLeanImt(pool.map(aspLeaf))
	const signedAt = c.anchor.globalVariables.timestamp - signedBefore
	const record: AspRecordV1 = {
		sequence: 3n,
		poolRoot: tree.root,
		birthRoot: BIRTH.root,
		l1Block: 100n,
		rootTime: signedAt - 30n,
		root: combineRoots(tree.root, BIRTH.root),
		priorRoot: 0n,
	}
	const binding: AspRecordBindingV1 = { chainId: c.core.chainId, rollupVersion: c.core.rollupVersion, registry: c.registry }
	const sign = (r: AspRecordV1, at: bigint, b: AspRecordBindingV1 = binding) => ASP_KEY.sign(aspRecordDigestV1(b, r, at))
	return { tree, record, signedAt, binding, sign }
}

/** What the client expects the S1 for `request` to list, from the client's own derivations. */
async function expectedBody(c: SpendChain, request: ValidityRequestV1, uniques: readonly bigint[]) {
	const token = AztecAddress.fromStringUnsafe(c.core.token)
	const nhkApp = (await computeAppNullifierHidingKey(c.nhkM, token)).toBigInt()
	const nullifier = async (unique: bigint) =>
		new Fr(await siloedNullifier({ contract: token, nullifier: await noteNullifier({ uniqueNoteHash: unique, nhkApp }) })).toString()
	const output = async (o: CreatedNote) =>
		new Fr(await clientSiloedNote({ ...o, label: o.label.toBigInt(), randomness: o.randomness.toBigInt() }, token)).toString()
	const amount = (e: ExitEntry) => e.parts.reduce((sum, p) => sum + p.amount, 0n)
	return {
		kind: "screened",
		linkHash: linkHashV1(c.core),
		anchorBlockHash: (await c.anchor.hash()).toString(),
		requiredNullifiers: await Promise.all(uniques.map(nullifier)),
		siloedNoteHashes: await Promise.all(request.outputs.map(output)),
		exitMessageHashes: request.exits.map((e) =>
			l2ToL1MessageHash({ ...c.core, content: exitContentV1({ payee: e.payee, amount: amount(e) }) }),
		),
	}
}

/** The spends, outputs and exits of `shape`, and each spend's unique hash in T0. */
async function partsOf(c: SpendChain, shape: ScreenedChange["shape"]) {
	const owner = c.owner.address
	const first: SpentNote = { ...c.fields, creation: c.creation }
	const change = (label: Fr, spent: bigint, randomness: bigint): CreatedNote => ({
		owner,
		label,
		value: c.fields.value - spent,
		randomness: new Fr(randomness),
	})
	if (shape === "oneExit") {
		const exits: ExitEntry[] = [{ kind: "screened", payee: PAYEE, parts: [{ label: c.fields.label, amount: AMOUNT }] }]
		return { spends: [first], outputs: [change(c.fields.label, AMOUNT, 0xc4a6en)], exits, uniques: [c.unique] }
	}
	const to = (await accountAddress(1)).address
	if (shape !== "pairExit" && shape !== "labelsTransfer") {
		const outputs = [
			{ owner: to, label: c.fields.label, value: AMOUNT, randomness: new Fr(0x70n) },
			change(c.fields.label, AMOUNT, 0xc4a6en),
		]
		return { spends: [first], outputs, exits: [] as ExitEntry[], uniques: [c.unique] }
	}
	const second = await secondNote(c)
	if (!second) throw new Error("a two-label spend needs the chain's second note")
	if (shape === "labelsTransfer") {
		const outputs = [
			{ owner: to, label: c.fields.label, value: AMOUNT, randomness: new Fr(0x70n) },
			change(c.fields.label, AMOUNT, 0xc4a6en),
			{ owner: to, label: second.fields.label, value: SECOND_AMOUNT, randomness: new Fr(0x71n) },
			change(second.fields.label, SECOND_AMOUNT, 0xc4a6fn),
		]
		return { spends: [first, second.spend], outputs, exits: [] as ExitEntry[], uniques: [c.unique, second.unique] }
	}
	const parts = [
		{ label: c.fields.label, amount: AMOUNT },
		{ label: second.fields.label, amount: SECOND_AMOUNT },
	]
	const outputs = [change(c.fields.label, AMOUNT, 0xc4a6en), change(second.fields.label, SECOND_AMOUNT, 0xc4a6fn)]
	return {
		spends: [first, second.spend],
		outputs,
		exits: [{ kind: "screened", payee: PAYEE, parts }] as ExitEntry[],
		uniques: [c.unique, second.unique],
	}
}

/**
 * `spendChain`'s world, its hub naming the listed token class unless `change` names another, with `request` a screened transfer of `AMOUNT` to fixture account 1, the change back to the
 * owner; for `oneExit`, one exit message to `PAYEE` of `AMOUNT` under the world's label, its change back to the owner;
 * for `labelsTransfer`, `AMOUNT` of the world's label and `SECOND_AMOUNT` of `SECOND_LABEL` to fixture account 1, each
 * label's change back to the owner; or, for `pairExit`, one exit message to `PAYEE` of `AMOUNT` under the world's label
 * and `SECOND_AMOUNT` under `SECOND_LABEL`, each label's change back to the owner. `asp` holds the signed record and one member for each label.
 */
export async function screenedWorld(classes: Classes, change: ScreenedChange = {}) {
	const pair = change.shape === "pairExit" || change.shape === "labelsTransfer"
	const listed = { tokenClass: Fr.fromHexString(SCREENED_TOKEN_CLASSES[0]!), ...change }
	const c = await spendChain(classes, pair ? { coOwner: true, coAccount: 0, coLabel: SECOND_LABEL, ...listed } : listed)
	const { spends, outputs, exits, uniques } = await partsOf(c, change.shape)
	const labels = [...new Set(spends.map((s) => s.label.toBigInt()))]
	const pool = change.pool ?? [3n, ...labels, 7n]
	const asp = signedRecord(c, pool, change.signedBefore ?? 60n)
	const request: ValidityRequestV1 = {
		core: c.core,
		proof: c.proof,
		anchor: c.anchor,
		kind: "screened",
		spends,
		claims: [],
		outputs,
		exits,
		asp: {
			liveness: { record: asp.record, signedAt: asp.signedAt, signature: asp.sign(asp.record, asp.signedAt) },
			members: labels.map((l) => member(asp.tree, pool, l)),
		},
	}
	const expected = await expectedBody(c, request, uniques)
	return { ...c, request, expected, asp, member: (label: bigint) => member(asp.tree, pool, label) }
}

export type ScreenedWorld = Awaited<ReturnType<typeof screenedWorld>>
