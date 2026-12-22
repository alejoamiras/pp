/**
 * A synthetic chain built the way the chain builds it, for tests whose requests must fold to their roots: real
 * trees, the registry's real `register_signer` leaf, and an S1 in the v1 encoding signed by a key from a public seed.
 * Nothing here is a recording.
 */
import {
	ARCHIVE_HEIGHT,
	L1_TO_L2_MSG_TREE_HEIGHT,
	MAX_L2_TO_L1_MSGS_PER_TX,
	MAX_NOTE_HASHES_PER_TX,
	MAX_NULLIFIERS_PER_TX,
	MAX_PRIVATE_LOGS_PER_TX,
	PRIVATE_LOG_SIZE_IN_FIELDS,
} from "@aztec-labs/constants"
import { BlockNumber, TreeLeafIndex } from "@aztec-labs/foundation/branded-types"
import { Buffer32 } from "@aztec-labs/foundation/buffer"
import { keccak256 } from "@aztec-labs/foundation/crypto/keccak"
import { publicKeyFromPrivateKey, signMessage } from "@aztec-labs/foundation/crypto/secp256k1-signer"
import { sha256 } from "@aztec-labs/foundation/crypto/sha256"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { MembershipWitness } from "@aztec-labs/foundation/trees"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import type { CompleteAddress } from "@aztec-labs/stdlib/contract"
import { computeMerkleHash } from "@aztec-labs/stdlib/hash"
import { PublicKeys } from "@aztec-labs/stdlib/keys"
import { PrivateLog } from "@aztec-labs/stdlib/logs"
import { AppendOnlyTreeSnapshot } from "@aztec-labs/stdlib/trees"
import {
	BlockHeader,
	computeTxEffectMembershipWitness,
	GlobalVariables,
	PartialStateReference,
	StateReference,
	TxEffect,
} from "@aztec-labs/stdlib/tx"
import { exitContentV1, l2ToL1MessageHash } from "@pp/bridge-spec"
import {
	type LinkCore,
	linkHashV1,
	type ValidityBodyV1,
	type ValidityKind,
	type ValidityV1,
	validityDigestV1,
	validityLogsV1,
	validitySiloedTagV1,
} from "@pp/bridge-spec/aztec"
import { registerSignerLeaf } from "@pp/bridge-spec/aztec/register-signer"
import { MAX_TX_EFFECTS_TREE_DEPTH } from "../src/hints"
import type { ArchiveWitness, InstancePreimage, SettleRequestV2, SpentNote, ValidityRequestV1 } from "../src/policy-signer"
import { toTxEffectHintData } from "../src/tx-effect-hint"

type Hex = `0x${string}`

/**
 * A Merkle tree of `height` holding `leaves` at their indices, every other leaf zero: each empty subtree hashes as an
 * append-only tree's does, so a zero leaf folds to the root a tree without it has.
 */
export async function sparseTree(height: number, leaves: ReadonlyMap<bigint, Fr>) {
	const empty = [Fr.ZERO]
	for (let k = 0; k < height; k++) empty.push(await computeMerkleHash(empty[k]!, empty[k]!))
	const levels: Map<bigint, Fr>[] = [new Map(leaves)]
	for (let k = 0; k < height; k++) {
		const up = new Map<bigint, Fr>()
		const node = (j: bigint) => levels[k]!.get(j) ?? empty[k]!
		for (const i of levels[k]!.keys()) {
			const left = i & ~1n
			if (!up.has(left >> 1n)) up.set(left >> 1n, await computeMerkleHash(node(left), node(left + 1n)))
		}
		levels.push(up)
	}
	const path = (i: bigint) => levels.slice(0, height).map((level, k) => level.get((i >> BigInt(k)) ^ 1n) ?? empty[k]!)
	return { root: levels[height]!.get(0n) ?? empty[height]!, path }
}

/** The seed of the one key the synthetic registry has registered. */
export const REGISTERED_SIGNER = "pp.fixture.settle.signer.v1"

/** A secp256k1 key from a public seed: its key `x ‖ y`, its L1 address, and its raw signature over a digest. */
export function seededSigner(seed: string) {
	const privateKey = sha256(Buffer.from(seed))
	const publicKey = publicKeyFromPrivateKey(privateKey).subarray(1)
	return {
		publicKey,
		address: `0x${keccak256(publicKey).subarray(12).toString("hex")}` as Hex,
		sign: (digest: Hex): Hex => signMessage(Buffer32.fromString(digest), privateKey).toString() as Hex,
	}
}

/** `fields` as one private log. */
export const privateLog = (fields: readonly bigint[]) =>
	PrivateLog.fromBlobFields(
		fields.length,
		fields.map((f) => new Fr(f)),
	)

/** What a test changes in the chain; everything else is the one coherent default. */
export type WorldChange = {
	/** T's logs under the token's validity tag, from S1's own. */
	logs?: (s1: PrivateLog[]) => PrivateLog[]
	/** T's L2→L1 messages, from the exit's; by default another message, then the exit's at index 1. */
	messages?: (exit: Fr) => Fr[]
	/** S1's exit list, from the exit's message. */
	exits?: (exit: Fr) => Fr[]
	/** S1's required nullifiers, from T's. */
	required?: (nullifiers: Fr[]) => Fr[]
	/** S1's signature, from the one its key makes. */
	signature?: (signed: Hex) => Hex
	/** The seed of the key that signs S1; only `REGISTERED_SIGNER`'s is registered. */
	signer?: string
	/** The key S1 publishes, 64 bytes `x ‖ y`; by default the one that signs it. */
	signerKeyField?: Buffer
	/** S1's kind; by default `screened`. */
	kind?: ValidityKind
	/** Seconds from the anchor block's timestamp, `ANCHOR_TIME`, to T's; 0 by default. */
	landsAfter?: bigint
	/** The archive leaf T's header sits at; T is block 3. */
	tAt?: bigint
	/** The L1→L2 tree position of the registration leaf, which the registry made for index 5. */
	regAt?: bigint
	/**
	 * The S1 body T carries, which the registered key signs: T then spends its required nullifiers and sends its first
	 * exit message at index 1. By default a body over T's own burn and exit, anchored at block 2.
	 */
	body?: ValidityBodyV1
	/** The anchor the request proves S1's anchor block by; block 2 in the archive by default. */
	anchor?: ArchiveWitness
}

/** The anchor block's timestamp: far from 0, so a check that drops it reads another bound. */
export const ANCHOR_TIME = 1_700_000_000n

export const headerAt = (block: number, fields: Parameters<typeof BlockHeader.empty>[0] = {}, timestamp = 0n) =>
	BlockHeader.empty({ globalVariables: GlobalVariables.empty({ blockNumber: BlockNumber(block), timestamp }), ...fields })

export const leafOf = async (h: BlockHeader) => new Fr((await h.hash()).toBuffer())

/** The public exit T makes: 25 to a fixed payee, its message at index 1. */
export const EXIT = { payee: "0x00000000000000000000000000000000000000Ee", amount: 25n, indexInTx: 1 } as const

/** S1 over T's burn and exit, and its logs under the token's tag. */
async function signedS1(core: LinkCore, anchor: BlockHeader, nullifiers: Fr[], exit: Fr, change: WorldChange) {
	const body = change.body ?? {
		kind: change.kind ?? ("screened" as const),
		linkHash: linkHashV1(core),
		anchorBlockHash: (await anchor.hash()).toString() as Hex,
		requiredNullifiers: (change.required ?? ((n) => n))(nullifiers).map((n) => n.toString() as Hex),
		siloedNoteHashes: [],
		exitMessageHashes: (change.exits ?? ((m) => [m]))(exit).map((m) => m.toString() as Hex),
	}
	const signer = seededSigner(change.signer ?? REGISTERED_SIGNER)
	const signature = (change.signature ?? ((h) => h))(signer.sign(validityDigestV1(body)))
	const signerKey = `0x${(change.signerKeyField ?? signer.publicKey).toString("hex")}` as Hex
	const s1: ValidityV1 = { ...body, signerKey, registrationLeafIndex: 5n, signature }
	const tag = await validitySiloedTagV1(core.token)
	return { s1, logs: (await validityLogsV1(s1)).map((l) => privateLog([tag, ...l.slice(1)])) }
}

/** The archive of blocks 2 to 4, T's header at `tAt`, and block 4 its tip over the L1→L2 tree `l1ToL2Root`. */
async function archiveOf(anchor: BlockHeader, tBlock: BlockHeader, tAt: bigint, l1ToL2Root: Fr) {
	const leaves = new Map([
		[2n, await leafOf(anchor)],
		[tAt, await leafOf(tBlock)],
	])
	const prior = await sparseTree(ARCHIVE_HEIGHT, leaves)
	const tip = headerAt(4, {
		lastArchive: new AppendOnlyTreeSnapshot(prior.root, TreeLeafIndex(4)),
		state: new StateReference(new AppendOnlyTreeSnapshot(l1ToL2Root, TreeLeafIndex(6)), PartialStateReference.empty()),
	})
	leaves.set(4n, await leafOf(tip))
	return { tip, archive: await sparseTree(ARCHIVE_HEIGHT, leaves) }
}

/**
 * One chain where every part folds to its root. T is the second of three transactions in block 3. It makes the
 * public exit `EXIT` and carries an S1 anchored at block 2. The registered key's registration is leaf 5 of block 4's
 * L1→L2 tree. Blocks 2 to 4 are the archive of checkpoint 7, block 4 is its tip, and `request` is the settle request
 * those parts make.
 */
export async function settleWorld(core: LinkCore, change: WorldChange = {}) {
	const [before, after, drawn] = await Promise.all([0, 1, 2].map(() => TxEffect.random({ maxEffects: 2, numPublicCallsPerTx: 0 })))
	const exit = Fr.fromHexString(
		change.body?.exitMessageHashes[0] ??
			l2ToL1MessageHash({ ...core, content: exitContentV1({ payee: EXIT.payee, amount: EXIT.amount }) }),
	)
	const anchor = headerAt(2, {}, ANCHOR_TIME)
	const nullifiers = change.body ? change.body.requiredNullifiers.map((n) => Fr.fromHexString(n)) : [Fr.random(), Fr.random()]
	const { s1, logs } = await signedS1(core, anchor, nullifiers, exit, change)
	const unrelated = privateLog([await validitySiloedTagV1(`0x${"0de1".padStart(64, "0")}`), 1n, 2n])
	const messages = (change.messages ?? ((m) => [Fr.random(), m]))(exit)
	const shown = [unrelated, ...(change.logs ?? ((l) => l))(logs)]
	const t = new TxEffect(
		drawn!.revertCode,
		drawn!.txHash,
		drawn!.transactionFee,
		drawn!.noteHashes,
		nullifiers,
		messages,
		[],
		shown,
		[],
		[],
	)
	const effects = await computeTxEffectMembershipWitness([before!, t, after!], 1)
	const tBlock = headerAt(3, { txEffectsTreeRoot: effects.root }, ANCHOR_TIME + (change.landsAfter ?? 0n))
	const key = await registerSignerLeaf(core, seededSigner(REGISTERED_SIGNER).publicKey, 5n)
	const regAt = change.regAt ?? 5n
	const l1ToL2 = await sparseTree(L1_TO_L2_MSG_TREE_HEIGHT, new Map([[regAt, key]]))
	const tAt = change.tAt ?? 3n
	const { tip, archive } = await archiveOf(anchor, tBlock, tAt, l1ToL2.root)
	const at = (h: BlockHeader) => ({ header: h, siblingPath: archive.path(BigInt(h.getBlockNumber())) as never })
	const request: SettleRequestV2 = {
		core,
		checkpointNumber: 7n,
		archiveRoot: archive.root.toString() as Hex,
		tx: {
			archiveMembershipWitness: new MembershipWitness(ARCHIVE_HEIGHT, tAt, archive.path(tAt) as never),
			txEffectsHints: {
				txBlockHeader: tBlock,
				txEffect: await toTxEffectHintData(t),
				leafIndex: effects.leafIndex,
				siblingPath: effects.siblingPath.toFields(),
			},
		},
		indexInTx: EXIT.indexInTx,
		anchor: change.anchor ?? at(anchor),
		reg: { archive: at(tip), leaf: new MembershipWitness(L1_TO_L2_MSG_TREE_HEIGHT, regAt, l1ToL2.path(regAt) as never) },
	}
	return { core, exit, t, txs: [before!, t, after!], effects, anchor, tBlock, tip, archive, l1ToL2, key, s1, request }
}

export type SettleWorld = Awaited<ReturnType<typeof settleWorld>>

/**
 * `w`'s request proven against the next checkpoint's archive instead: the same chain with block 5 appended, so the same
 * T, anchor and registration, under checkpoint 8 and another root. With `registrationInNext`, block 5's L1→L2 tree
 * has grown by one message past the registration, and `reg` proves the registration from block 5 instead of block 4.
 */
export async function nextCheckpoint(w: SettleWorld, { registrationInNext = false } = {}): Promise<SettleRequestV2> {
	const tAt = w.request.tx.archiveMembershipWitness.leafIndex
	const regAt = w.request.reg.leaf.leafIndex
	const grown = await sparseTree(
		L1_TO_L2_MSG_TREE_HEIGHT,
		new Map([
			[regAt, w.key],
			[regAt + 1n, new Fr(7n)],
		]),
	)
	const next = headerAt(5, {
		lastArchive: new AppendOnlyTreeSnapshot(w.archive.root, TreeLeafIndex(5)),
		...(registrationInNext && {
			state: new StateReference(
				new AppendOnlyTreeSnapshot(grown.root, TreeLeafIndex(Number(regAt) + 2)),
				PartialStateReference.empty(),
			),
		}),
	})
	const archive = await sparseTree(
		ARCHIVE_HEIGHT,
		new Map([
			[2n, await leafOf(w.anchor)],
			[tAt, await leafOf(w.tBlock)],
			[4n, await leafOf(w.tip)],
			[5n, await leafOf(next)],
		]),
	)
	const path = (i: bigint) => archive.path(i) as never
	const { request: r } = w
	return {
		...r,
		checkpointNumber: 8n,
		archiveRoot: archive.root.toString() as Hex,
		tx: { ...r.tx, archiveMembershipWitness: new MembershipWitness(ARCHIVE_HEIGHT, tAt, path(tAt)) },
		anchor: { ...r.anchor, siblingPath: path(2n) },
		reg: registrationInNext
			? {
					archive: { header: next, siblingPath: path(5n) },
					leaf: new MembershipWitness(L1_TO_L2_MSG_TREE_HEIGHT, regAt, grown.path(regAt) as never),
				}
			: { ...r.reg, archive: { ...r.reg.archive, siblingPath: path(4n) } },
	}
}

/** A link with every word fixed, for tests that need no client deployment. */
export const SYNTHETIC_CORE: LinkCore = {
	chainId: 31337n,
	rollupVersion: 1n,
	teeRegistry: "0x7e00000000000000000000000000000000000007",
	teeL2Recipient: `0x${"11".repeat(32)}`,
	hub: `0x${"0a".repeat(32)}`,
	token: `0x${"0b".repeat(32)}`,
	portal: "0xb0b0000000000000000000000000000000000b0b",
}

/**
 * `r` with every array the schema bounds at its bound, every field at its widest and the checkpoint at its largest: the
 * largest request it takes, short of strings the transport alone bounds. The policy refuses it.
 */
export function largestSettleRequest(r: SettleRequestV2): SettleRequestV2 {
	const widest = new Fr(Fr.MODULUS - 1n)
	const n = (k: number) => Array.from({ length: k }, () => widest)
	const h = r.tx.txEffectsHints
	const txEffect = {
		...h.txEffect,
		noteHashes: n(MAX_NOTE_HASHES_PER_TX),
		nullifiers: n(MAX_NULLIFIERS_PER_TX),
		l2ToL1Msgs: n(MAX_L2_TO_L1_MSGS_PER_TX),
		privateLogs: Array.from({ length: MAX_PRIVATE_LOGS_PER_TX }, () => n(PRIVATE_LOG_SIZE_IN_FIELDS)),
	}
	const txEffectsHints = {
		...h,
		txEffect,
		leafIndex: 2n ** BigInt(MAX_TX_EFFECTS_TREE_DEPTH) - 1n,
		siblingPath: n(MAX_TX_EFFECTS_TREE_DEPTH),
	}
	return { ...r, checkpointNumber: 2n ** 256n - 1n, tx: { ...r.tx, txEffectsHints } }
}

/** A validity request before the wallet adds each spend's binder. */
type ValidityDraft = Omit<ValidityRequestV1, "spends"> & { spends: Omit<SpentNote, "binder">[] }

/**
 * The wire JSON, as `jsonStringify` writes it, of a `claims` request with one spend, owned by `owner`, that has no
 * `binder` key; `ValidityRequestV1Schema` takes it once that spend has one. Every value is well-formed, but the parts
 * are not consistent with each other, so it serves tests of the request's shape and never the policy's verdict.
 */
export async function syntheticValidityDraft(owner: CompleteAddress): Promise<Record<string, unknown>> {
	const w = await settleWorld(SYNTHETIC_CORE)
	const preimage: InstancePreimage = {
		salt: Fr.ZERO,
		deployer: AztecAddress.ZERO,
		contractClassId: Fr.ZERO,
		publicKeys: PublicKeys.default(),
		constructorArgs: [Fr.ZERO, Fr.ZERO, Fr.ZERO],
	}
	const draft: ValidityDraft = {
		core: w.core,
		proof: {
			erc20: `0x${"e2".repeat(20)}`,
			metadata: { nameWord: `0x${"00".repeat(32)}`, symbolWord: `0x${"00".repeat(32)}`, decimals: 18 },
			register: w.request.reg.leaf,
			hubPreimage: preimage,
			aspRegistryPreimage: { ...preimage, constructorArgs: [Fr.ZERO, Fr.ZERO, Fr.ZERO, Fr.ZERO, Fr.ZERO] },
		},
		anchor: w.tBlock,
		kind: "claims",
		spends: [
			{
				owner,
				label: new Fr(1n),
				value: EXIT.amount,
				randomness: new Fr(2n),
				creation: {
					tx: { anchorRelation: { kind: "txBlockIsAnchor" }, txEffectsHints: w.request.tx.txEffectsHints },
					reg: w.request.reg,
					s1Anchor: w.request.anchor,
				},
			},
		],
		claims: [],
		outputs: [],
		exits: [],
	}
	return JSON.parse(jsonStringify(draft))
}
