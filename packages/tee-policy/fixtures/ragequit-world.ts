/**
 * A synthetic ragequit, built the way the chain builds it: a note created by a real transaction effect under an S1 the
 * registered key signed, real archive and L1→L2 trees, and every hash through the client's own derivation. Nothing
 * here is a recording.
 */
import { ARCHIVE_HEIGHT, L1_TO_L2_MSG_TREE_HEIGHT } from "@aztec-labs/constants"
import { TreeLeafIndex } from "@aztec-labs/foundation/branded-types"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import type { GrumpkinScalar } from "@aztec-labs/foundation/curves/grumpkin"
import { MembershipWitness } from "@aztec-labs/foundation/trees"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { CompleteAddress } from "@aztec-labs/stdlib/contract"
import { computeAppNullifierHidingKey, deriveMasterNullifierHidingSecretKey } from "@aztec-labs/stdlib/keys"
import type { PrivateLog } from "@aztec-labs/stdlib/logs"
import { AppendOnlyTreeSnapshot } from "@aztec-labs/stdlib/trees"
import { type BlockHeader, computeTxEffectMembershipWitness, PartialStateReference, StateReference, TxEffect } from "@aztec-labs/stdlib/tx"
import { l2ToL1MessageHash, ragequitContentV1 } from "@pp/bridge-spec"
import {
	type LinkCore,
	linkHashV1,
	type ValidityKind,
	type ValidityV1,
	validityDigestV1,
	validityLogsV1,
	validitySiloedTagV1,
} from "@pp/bridge-spec/aztec"
import {
	labelledNoteHash,
	noteHashNonce,
	noteNullifier,
	siloedNoteHash,
	siloedNullifier,
	uniqueNoteHash,
} from "@pp/bridge-spec/aztec/notes"
import { registerSignerLeaf } from "@pp/bridge-spec/aztec/register-signer"
import type { ArchiveWitness, CreatedNote, ExitEntry, SpentNote, ValidityRequestV1 } from "../src/policy-signer"
import { toTxEffectHintData } from "../src/tx-effect-hint"
import { fixtureSecretKey } from "./accounts"
import { type Classes, deployment, ERC20, METADATA, REGISTER_AT, registerMessage } from "./claims-world"
import { ANCHOR_TIME, headerAt, leafOf, privateLog, REGISTERED_SIGNER, seededSigner, sparseTree } from "./synthetic"

type Hex = `0x${string}`

/** The registration's leaf in the L1→L2 tree, past the factory's `register` message. */
export const SIGNER_AT = 5n
/** T0's note hashes: the spent note's unique hash sits at this index, the others are unrelated. */
const NOTE_AT = 1
/** Where T0 holds the second owner's note, when the world has one. */
const CO_NOTE_AT = 2
export const LABEL = 0x1abe1n
const VALUE = 40n
const AMOUNT = 25n
const CHANGE_RANDOMNESS = 0xc4a6en
const PAYEE: Hex = "0x00000000000000000000000000000000000000aa"

/** What a test changes in the world before the request is built from it; everything else is the one coherent default. */
export type RagequitChange = {
	/** The indices of T0's note hashes that hold the note's unique hash for their own nonce; `[NOTE_AT]` by default. */
	heldAt?: number[]
	/** The creating S1's listed note hashes, from the note's siloed hash. */
	listed?: (siloed: Fr) => Fr[]
	/** The creating S1's required nullifiers, from T0's. */
	required?: (nullifiers: Fr[]) => Fr[]
	/** The seed of the key that signs the creating S1; only `REGISTERED_SIGNER`'s is registered. */
	signer?: string
	/** The key the creating S1 publishes, 64 bytes `x ‖ y`; by default the one that signs it. */
	signerKey?: Buffer
	/** The creating S1's kind; `screened` by default. */
	creationKind?: ValidityKind
	/** Seconds from the creating S1's anchor block, at `ANCHOR_TIME`, to T0's block; 12 by default. */
	creationLandsAfter?: bigint
	/** The exit message hashes the creating S1 names; none by default. T0 sends no L2→L1 message. */
	creationExits?: Fr[]
	/** The registration leaf index the creating S1 names; its key's own leaf by default. */
	creationRegistrationIndex?: bigint
	/** The creating S1's signature, from the one its key makes. */
	signature?: (signature: Hex) => Hex
	/** The link the creating S1 names; the deployment's by default. */
	s1Core?: (core: LinkCore) => LinkCore
	/** T0's logs under the token's validity tag, from the creating S1's own. */
	logs?: (s1: PrivateLog[]) => PrivateLog[]
	/** The header the creating S1 is anchored at, from block 2's; block 2 is in the anchor's archive. */
	s1Anchor?: (block2: BlockHeader) => BlockHeader
	/** The archive leaf T0's block 3 is put at, and its witness names; its number by default. */
	archivedAt?: bigint
	/** T0 is in the anchor block itself rather than in block 3. */
	inAnchor?: boolean
	/** One exit for each amount; the note's value left over is the change, and no change note is made when none is. */
	amounts?: bigint[]
	/** T0 also creates, and its S1 also lists, a second note; the world returns its spend as `coSpend`. */
	coOwner?: boolean
	/** The fixture account that owns the second note; account 1 by default, so 0 gives the owner a second note. */
	coAccount?: number
	/** The label of the second note; the world's own by default. */
	coLabel?: bigint
	/** The token class the deployment's hub names; a synthetic one by default. */
	tokenClass?: Fr
	/** The rollup version the deployment's link names; 1 by default. */
	rollupVersion?: bigint
}

/** A `private_balances` note's siloed hash, through the client's own derivation. */
export async function clientSiloedNote(n: { owner: AztecAddress; label: bigint; value: bigint; randomness: bigint }, token: AztecAddress) {
	return await siloedNoteHash({ contract: token, noteHash: await labelledNoteHash({ ...n, storageSlot: 10n }) })
}

/** Fixture account `account`'s complete address. */
export const accountAddress = (account: number) =>
	CompleteAddress.fromSecretKeyAndPartialAddress(fixtureSecretKey(account), new Fr(0x9a27n + BigInt(account)))

/** A note of `VALUE` under `label` that fixture account `account` owns: its siloed hash and the fields a spend of it has. */
async function ownedNote(account: number, randomness: bigint, token: AztecAddress, label = LABEL) {
	const secretKey = fixtureSecretKey(account)
	const owner = await accountAddress(account)
	const nhkM = deriveMasterNullifierHidingSecretKey(secretKey)
	const siloed = new Fr(await clientSiloedNote({ owner: owner.address, label, value: VALUE, randomness }, token))
	const fields = {
		owner,
		label: new Fr(label),
		value: VALUE,
		randomness: new Fr(randomness),
		binder: { kind: "masterNhk" as const, nhkM },
	}
	return { owner, nhkM, siloed, fields }
}

/** S1 for the operation that created the note, and its logs under the token's tag. */
async function creatingS1(core: LinkCore, s1Anchor: BlockHeader, nullifiers: Fr[], siloed: Fr, change: RagequitChange) {
	const body = {
		kind: change.creationKind ?? ("screened" as const),
		linkHash: linkHashV1((change.s1Core ?? ((c) => c))(core)),
		anchorBlockHash: (await s1Anchor.hash()).toString() as Hex,
		requiredNullifiers: (change.required ?? ((n) => n))(nullifiers).map((n) => n.toString() as Hex),
		siloedNoteHashes: (change.listed ?? ((h) => [h]))(siloed).map((h) => h.toString() as Hex),
		exitMessageHashes: (change.creationExits ?? []).map((m) => m.toString() as Hex),
	}
	const signer = seededSigner(change.signer ?? REGISTERED_SIGNER)
	const s1: ValidityV1 = {
		...body,
		signerKey: `0x${(change.signerKey ?? signer.publicKey).toString("hex")}`,
		registrationLeafIndex: change.creationRegistrationIndex ?? SIGNER_AT,
		signature: (change.signature ?? ((s) => s))(signer.sign(validityDigestV1(body))),
	}
	const tag = await validitySiloedTagV1(core.token)
	return (await validityLogsV1(s1)).map((l) => privateLog([tag, ...l.slice(1)]))
}

/** T0: the second of three txs in its block; `held` maps an index of its note hashes to the siloed note it holds there. */
async function creatingTx(held: ReadonlyMap<number, Fr>, logs: (nullifiers: Fr[]) => Promise<PrivateLog[]>) {
	const [before, after, drawn] = await Promise.all([0, 1, 2].map(() => TxEffect.random({ maxEffects: 2, numPublicCallsPerTx: 0 })))
	const nullifiers = [Fr.random(), Fr.random()]
	const first = nullifiers[0]!.toBigInt()
	const noteHashes = await Promise.all(
		[0, 1, 2].map(async (noteIndex) => {
			const siloed = held.get(noteIndex)
			if (!siloed) return Fr.random()
			const noteNonce = await noteHashNonce({ firstNullifier: first, noteIndex })
			return new Fr(await uniqueNoteHash({ noteNonce, siloedNoteHash: siloed.toBigInt() }))
		}),
	)
	const t0 = new TxEffect(
		drawn!.revertCode,
		drawn!.txHash,
		drawn!.transactionFee,
		noteHashes,
		nullifiers,
		[],
		[],
		await logs(nullifiers),
		[],
		[],
	)
	return { t0, txs: [before!, t0, after!], nullifiers }
}

/** The L1→L2 tree every block from 4 on carries: the factory's registration of the token and the signer's registration. */
async function l1ToL2Of(core: LinkCore) {
	const tree = await sparseTree(
		L1_TO_L2_MSG_TREE_HEIGHT,
		new Map([
			[REGISTER_AT, await registerMessage(core, core.portal, METADATA)],
			[SIGNER_AT, await registerSignerLeaf(core, seededSigner(REGISTERED_SIGNER).publicKey, SIGNER_AT)],
		]),
	)
	const state = new StateReference(
		new AppendOnlyTreeSnapshot(tree.root, TreeLeafIndex(Number(SIGNER_AT) + 1)),
		PartialStateReference.empty(),
	)
	return { tree, state }
}

/** What the client expects the S1 for a world's request to list, from the client's own derivations. */
async function expectedBody(w: { core: LinkCore; anchor: BlockHeader; nhkM: GrumpkinScalar; unique: bigint; request: ValidityRequestV1 }) {
	const token = AztecAddress.fromStringUnsafe(w.core.token)
	const nhkApp = (await computeAppNullifierHidingKey(w.nhkM, token)).toBigInt()
	const nullifier = await siloedNullifier({ contract: token, nullifier: await noteNullifier({ uniqueNoteHash: w.unique, nhkApp }) })
	const outputs = w.request.outputs.map(async (o) =>
		new Fr(await clientSiloedNote({ ...o, label: o.label.toBigInt(), randomness: o.randomness.toBigInt() }, token)).toString(),
	)
	return {
		kind: "ragequit",
		linkHash: linkHashV1(w.core),
		anchorBlockHash: (await w.anchor.hash()).toString(),
		requiredNullifiers: [new Fr(nullifier).toString()],
		siloedNoteHashes: await Promise.all(outputs),
		exitMessageHashes: w.request.exits.map((e) =>
			l2ToL1MessageHash({ ...w.core, content: ragequitContentV1({ payee: e.payee, amount: e.parts[0]!.amount, label: LABEL }) }),
		),
	}
}

/** T0's block time: `creationLandsAfter` past the creating S1's anchor block, at `ANCHOR_TIME`. */
const t0LandedAt = (change: RagequitChange): bigint => ANCHOR_TIME + (change.creationLandsAfter ?? 12n)

/** The spending anchor's time: T0's when T0 is in it, else three years on, so only T0's own time keeps S1 in its window. */
const spentAt = (change: RagequitChange, landed: bigint): bigint => (change.inAnchor ? landed : landed + 3n * 365n * 86_400n)

/**
 * One chain where every part of a spend folds. Fixture account 0 owns a note of `VALUE` under `LABEL`, created by T0,
 * the second of three txs in block 3, under an S1 anchored at block 2 that the registered key signed for the
 * deployment's link; the key's registration is in block 4's L1→L2 tree. The anchor is block 5, whose archive holds
 * blocks 2 to 4 and whose L1→L2 tree also holds the factory's registration of the token.
 */
export async function spendChain(classes: Classes, change: RagequitChange = {}) {
	const { core, hubArgs, hubPreimage, aspRegistryPreimage } = await deployment(classes, change.tokenClass, change.rollupVersion)
	const token = AztecAddress.fromStringUnsafe(core.token)
	const { owner, nhkM, siloed, fields } = await ownedNote(0, 0x5eedn, token)
	const co = change.coOwner ? await ownedNote(change.coAccount ?? 1, 0xc0n, token, change.coLabel) : undefined
	const heldAt = change.heldAt ?? [NOTE_AT]
	if (co && heldAt.includes(CO_NOTE_AT)) throw new Error(`index ${CO_NOTE_AT} holds the second owner's note`)
	const held = new Map([...heldAt.map((i) => [i, siloed] as const), ...(co ? [[CO_NOTE_AT, co.siloed] as const] : [])])

	const block2 = headerAt(2, {}, ANCHOR_TIME)
	const landed = t0LandedAt(change)
	const s1Anchor = (change.s1Anchor ?? ((h) => h))(block2)
	const listed = { ...change, listed: (h: Fr) => [...(change.listed ?? ((x: Fr) => [x]))(h), ...(co ? [co.siloed] : [])] }
	const signed = (nullifiers: Fr[]) => creatingS1(core, s1Anchor, nullifiers, siloed, listed).then(change.logs ?? ((l) => l))
	const { t0, txs, nullifiers } = await creatingTx(held, signed)
	const effects = await computeTxEffectMembershipWitness(txs, 1)
	const t0Root = { txEffectsTreeRoot: effects.root }
	const block3 = headerAt(3, change.inAnchor ? {} : t0Root, landed)

	const l1ToL2 = await l1ToL2Of(core)
	const block4 = headerAt(4, { state: l1ToL2.state }, landed)
	const block3At = change.archivedAt ?? 3n
	const archive = await sparseTree(
		ARCHIVE_HEIGHT,
		new Map([
			[2n, await leafOf(block2)],
			[block3At, await leafOf(block3)],
			[4n, await leafOf(block4)],
		]),
	)
	const lastArchive = new AppendOnlyTreeSnapshot(archive.root, TreeLeafIndex(5))
	const anchor = headerAt(5, { lastArchive, state: l1ToL2.state, ...(change.inAnchor ? t0Root : {}) }, spentAt(change, landed))
	const at = (h: BlockHeader): ArchiveWitness => ({ header: h, siblingPath: archive.path(BigInt(h.getBlockNumber())) as never })
	const l1ToL2At = (i: bigint) => new MembershipWitness(L1_TO_L2_MSG_TREE_HEIGHT, i, l1ToL2.tree.path(i) as never)

	const creation: SpentNote["creation"] = {
		tx: {
			anchorRelation: change.inAnchor
				? { kind: "txBlockIsAnchor" }
				: {
						kind: "txBlockIsAncestorOfAnchor",
						archiveMembershipWitness: new MembershipWitness(ARCHIVE_HEIGHT, block3At, archive.path(block3At) as never),
					},
			txEffectsHints: {
				txBlockHeader: change.inAnchor ? anchor : block3,
				txEffect: await toTxEffectHintData(t0),
				leafIndex: effects.leafIndex,
				siblingPath: effects.siblingPath.toFields(),
			},
		},
		reg: { archive: at(block4), leaf: l1ToL2At(SIGNER_AT) },
		s1Anchor: at(block2),
	}
	const proof: ValidityRequestV1["proof"] = {
		erc20: ERC20,
		metadata: METADATA,
		register: l1ToL2At(REGISTER_AT),
		hubPreimage,
		aspRegistryPreimage,
	}
	const unique = await uniqueIn(nullifiers, siloed, heldAt[0] ?? NOTE_AT)
	const registry = AztecAddress.fromFieldUnsafe(hubArgs[2]!).toString() as Hex
	const chain = { core, registry, proof, owner, nhkM, fields, creation, unique, co }
	return { ...chain, t0, nullifiers, block2, block3, block4, anchor, archive, l1ToL2: l1ToL2.tree }
}

export type SpendChain = Awaited<ReturnType<typeof spendChain>>

/** The unique hash T0, whose nullifiers are `nullifiers`, gives the note siloed as `siloed` at `noteIndex`. */
async function uniqueIn(nullifiers: Fr[], siloed: Fr, noteIndex: number): Promise<bigint> {
	const noteNonce = await noteHashNonce({ firstNullifier: nullifiers[0]!.toBigInt(), noteIndex })
	return await uniqueNoteHash({ noteNonce, siloedNoteHash: siloed.toBigInt() })
}

/** The chain's second note as a spend, with its unique hash in T0; undefined when the chain has none. */
export async function secondNote(c: SpendChain) {
	if (!c.co) return undefined
	const spend: SpentNote = { ...c.co.fields, creation: c.creation }
	return { ...c.co, spend, unique: await uniqueIn(c.nullifiers, c.co.siloed, CO_NOTE_AT) }
}

/** `spendChain`'s world with `request` ragequitting `AMOUNT` of the note to `PAYEE`, the change back to its owner. */
export async function ragequitWorld(classes: Classes, change: RagequitChange = {}) {
	const c = await spendChain(classes, change)
	const { core, owner, nhkM, fields, creation, anchor, unique } = c
	const amounts = change.amounts ?? [AMOUNT]
	const rest = amounts.reduce((left, a) => left - a, VALUE)
	const outputs: CreatedNote[] =
		rest > 0n ? [{ owner: owner.address, label: fields.label, value: rest, randomness: new Fr(CHANGE_RANDOMNESS) }] : []
	const exits: ExitEntry[] = amounts.map((amount) => ({ kind: "ragequit", payee: PAYEE, parts: [{ label: fields.label, amount }] }))
	const request: ValidityRequestV1 = {
		core,
		proof: c.proof,
		anchor,
		kind: "ragequit",
		spends: [{ ...fields, creation }],
		claims: [],
		outputs,
		exits,
	}
	const expected = await expectedBody({ core, anchor, nhkM, unique, request })
	const { t0, nullifiers, block2, block3, block4, archive, l1ToL2 } = c
	const coSpend = (await secondNote(c))?.spend
	const { registry } = c
	return { core, registry, owner, nhkM, t0, nullifiers, block2, block3, block4, anchor, archive, l1ToL2, request, expected, coSpend }
}

export type RagequitWorld = Awaited<ReturnType<typeof ragequitWorld>>
