/**
 * A synthetic ragequit, built the way the chain builds it: a note created by a real transaction effect under an S1 the
 * registered key signed, real archive and L1→L2 trees, and every hash through the client's own derivation. Nothing
 * here is a recording.
 */
import { ARCHIVE_HEIGHT, L1_TO_L2_MSG_TREE_HEIGHT } from "@aztec-labs/constants"
import { TreeLeafIndex } from "@aztec-labs/foundation/branded-types"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { MembershipWitness } from "@aztec-labs/foundation/trees"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { CompleteAddress } from "@aztec-labs/stdlib/contract"
import { deriveMasterNullifierHidingSecretKey } from "@aztec-labs/stdlib/keys"
import type { PrivateLog } from "@aztec-labs/stdlib/logs"
import { AppendOnlyTreeSnapshot } from "@aztec-labs/stdlib/trees"
import { type BlockHeader, computeTxEffectMembershipWitness, PartialStateReference, StateReference, TxEffect } from "@aztec-labs/stdlib/tx"
import { l2ToL1MessageHash, ragequitContentV1 } from "@pp/bridge-spec"
import { type LinkCore, linkHashV1, type ValidityV1, validityDigestV1, validityLogsV1, validitySiloedTagV1 } from "@pp/bridge-spec/aztec"
import { noteHashNonce, uniqueNoteHash } from "@pp/bridge-spec/aztec/notes"
import { registerSignerLeaf } from "@pp/bridge-spec/aztec/register-signer"
import { spendNullifier } from "../src/binder"
import { siloedLabelledNote } from "../src/notes"
import type { ArchiveWitness, CreatedNote, ExitEntry, SpentNote, ValidityRequestV1 } from "../src/policy-signer"
import { toTxEffectHintData } from "../src/tx-effect-hint"
import { fixtureSecretKey } from "./accounts"
import { type Classes, deployment, ERC20, METADATA, REGISTER_AT, registerMessage } from "./claims-world"
import { headerAt, leafOf, privateLog, REGISTERED_SIGNER, seededSigner, sparseTree } from "./synthetic"

type Hex = `0x${string}`

/** The registration's leaf in the L1→L2 tree, past the factory's `register` message. */
const SIGNER_AT = 5n
/** T0's note hashes: the spent note's unique hash sits at this index, the others are unrelated. */
const NOTE_AT = 1
const LABEL = 0x1abe1n
const VALUE = 40n
const AMOUNT = 25n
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
	/** The link the creating S1 names; the deployment's by default. */
	s1Core?: (core: LinkCore) => LinkCore
	/** T0's logs under the token's validity tag, from the creating S1's own. */
	logs?: (s1: PrivateLog[]) => PrivateLog[]
	/** The header the creating S1 is anchored at, from block 2's; block 2 is in the anchor's archive. */
	s1Anchor?: (block2: BlockHeader) => BlockHeader
}

/** S1 for the operation that created the note, and its logs under the token's tag. */
async function creatingS1(core: LinkCore, s1Anchor: BlockHeader, nullifiers: Fr[], siloed: Fr, change: RagequitChange) {
	const body = {
		linkHash: linkHashV1((change.s1Core ?? ((c) => c))(core)),
		anchorBlockHash: (await s1Anchor.hash()).toString() as Hex,
		requiredNullifiers: (change.required ?? ((n) => n))(nullifiers).map((n) => n.toString() as Hex),
		siloedNoteHashes: (change.listed ?? ((h) => [h]))(siloed).map((h) => h.toString() as Hex),
		exitMessageHashes: [],
	}
	const signer = seededSigner(change.signer ?? REGISTERED_SIGNER)
	const s1: ValidityV1 = {
		...body,
		signer: signer.address,
		registrationLeafIndex: SIGNER_AT,
		signature: signer.sign(validityDigestV1(body)),
	}
	const tag = await validitySiloedTagV1(core.token)
	return (await validityLogsV1(s1)).map((l) => privateLog([tag, ...l.slice(1)]))
}

/** T0: the second of three txs in its block, holding the note's unique hash at each of `heldAt`'s indices. */
async function creatingTx(siloed: Fr, logs: (nullifiers: Fr[]) => Promise<PrivateLog[]>, heldAt: readonly number[]) {
	const [before, after, drawn] = await Promise.all([0, 1, 2].map(() => TxEffect.random({ maxEffects: 2, numPublicCallsPerTx: 0 })))
	const nullifiers = [Fr.random(), Fr.random()]
	const first = nullifiers[0]!.toBigInt()
	const noteHashes = await Promise.all(
		[0, 1, 2].map(async (noteIndex) =>
			heldAt.includes(noteIndex)
				? new Fr(
						await uniqueNoteHash({
							noteNonce: await noteHashNonce({ firstNullifier: first, noteIndex }),
							siloedNoteHash: siloed.toBigInt(),
						}),
					)
				: Fr.random(),
		),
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

/**
 * One chain where every part of a ragequit folds. Fixture account 0 owns a note of `VALUE` under `LABEL`, created by
 * T0, the second of three txs in block 3, under an S1 anchored at block 2 that the registered key signed for the
 * deployment's link; the key's registration is in block 4's L1→L2 tree. The anchor is block 5, whose archive holds
 * blocks 2 to 4 and whose L1→L2 tree also holds the factory's registration of the token. `request` ragequits `AMOUNT`
 * of the note to `PAYEE`, returning the change to the owner.
 */
export async function ragequitWorld(classes: Classes, change: RagequitChange = {}) {
	const { core, hubPreimage } = await deployment(classes)
	const token = AztecAddress.fromStringUnsafe(core.token)
	const secretKey = fixtureSecretKey(0)
	const owner = await CompleteAddress.fromSecretKeyAndPartialAddress(secretKey, new Fr(0x9a27n))
	const nhkM = deriveMasterNullifierHidingSecretKey(secretKey)
	const note = { label: new Fr(LABEL), value: VALUE, randomness: new Fr(0x5eedn) }
	const siloed = new Fr(await siloedLabelledNote({ ...note, owner: owner.address, label: LABEL, randomness: 0x5eedn }, token))

	const block2 = headerAt(2)
	const s1Anchor = (change.s1Anchor ?? ((h) => h))(block2)
	const signed = (nullifiers: Fr[]) => creatingS1(core, s1Anchor, nullifiers, siloed, change).then(change.logs ?? ((l) => l))
	const { t0, txs, nullifiers } = await creatingTx(siloed, signed, change.heldAt ?? [NOTE_AT])
	const effects = await computeTxEffectMembershipWitness(txs, 1)
	const block3 = headerAt(3, { txEffectsTreeRoot: effects.root })

	const l1ToL2 = await sparseTree(
		L1_TO_L2_MSG_TREE_HEIGHT,
		new Map([
			[REGISTER_AT, await registerMessage(core, core.portal, METADATA)],
			[SIGNER_AT, await registerSignerLeaf(core, seededSigner(REGISTERED_SIGNER).publicKey, SIGNER_AT)],
		]),
	)
	const l1ToL2State = new StateReference(
		new AppendOnlyTreeSnapshot(l1ToL2.root, TreeLeafIndex(Number(SIGNER_AT) + 1)),
		PartialStateReference.empty(),
	)
	const block4 = headerAt(4, { state: l1ToL2State })
	const archive = await sparseTree(
		ARCHIVE_HEIGHT,
		new Map([
			[2n, await leafOf(block2)],
			[3n, await leafOf(block3)],
			[4n, await leafOf(block4)],
		]),
	)
	const anchor = headerAt(5, { lastArchive: new AppendOnlyTreeSnapshot(archive.root, TreeLeafIndex(5)), state: l1ToL2State })
	const at = (h: BlockHeader): ArchiveWitness => ({ header: h, siblingPath: archive.path(BigInt(h.getBlockNumber())) as never })
	const l1ToL2At = (i: bigint) => new MembershipWitness(L1_TO_L2_MSG_TREE_HEIGHT, i, l1ToL2.path(i) as never)

	const spend: SpentNote = {
		owner,
		...note,
		binder: { kind: "masterNhk", nhkM },
		creation: {
			tx: {
				anchorRelation: {
					kind: "txBlockIsAncestorOfAnchor",
					archiveMembershipWitness: new MembershipWitness(ARCHIVE_HEIGHT, 3n, archive.path(3n) as never),
				},
				txEffectsHints: {
					txBlockHeader: block3,
					txEffect: await toTxEffectHintData(t0),
					leafIndex: effects.leafIndex,
					siblingPath: effects.siblingPath.toFields(),
				},
			},
			reg: { archive: at(block4), leaf: l1ToL2At(SIGNER_AT) },
			s1Anchor: at(block2),
		},
	}
	const changeNote: CreatedNote = { owner: owner.address, label: note.label, value: VALUE - AMOUNT, randomness: new Fr(0xc4a6en) }
	const exit: ExitEntry = { kind: "ragequit", payee: PAYEE, parts: [{ label: note.label, amount: AMOUNT }] }
	const request: ValidityRequestV1 = {
		core,
		proof: {
			erc20: ERC20,
			metadata: METADATA,
			register: l1ToL2At(REGISTER_AT),
			hubPreimage,
			aspRegistryPreimage: { ...hubPreimage, constructorArgs: [Fr.ZERO, Fr.ZERO, Fr.ZERO] },
		},
		anchor,
		kind: "ragequit",
		spends: [spend],
		claims: [],
		outputs: [changeNote],
		exits: [exit],
	}
	const unique = await uniqueNoteHash({
		noteNonce: await noteHashNonce({ firstNullifier: nullifiers[0]!.toBigInt(), noteIndex: NOTE_AT }),
		siloedNoteHash: siloed.toBigInt(),
	})
	/** What the client expects the S1 to list, from the client's own derivations. */
	const expected = {
		requiredNullifiers: [new Fr(await spendNullifier(nhkM, token, unique)).toString()],
		siloedNoteHashes: [new Fr(await siloedLabelledNote({ ...changeNote, label: LABEL, randomness: 0xc4a6en }, token)).toString()],
		exitMessageHashes: [l2ToL1MessageHash({ ...core, content: ragequitContentV1({ payee: PAYEE, amount: AMOUNT, label: LABEL }) })],
	}
	return { core, owner, nhkM, t0, nullifiers, block2, block3, block4, anchor, archive, l1ToL2, request, expected }
}

export type RagequitWorld = Awaited<ReturnType<typeof ragequitWorld>>
