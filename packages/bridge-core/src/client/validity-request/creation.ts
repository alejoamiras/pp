import { BlockNumber } from "@aztec-labs/foundation/branded-types"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { MembershipWitness } from "@aztec-labs/foundation/trees"
import { BlockHash } from "@aztec-labs/stdlib/block"
import type { AztecNode } from "@aztec-labs/stdlib/interfaces/client"
import { BlockHeader, type TxEffect, type TxHash } from "@aztec-labs/stdlib/tx"
import { type LinkCore, linkHashV1 } from "@pp/bridge-spec/aztec"
import { registerSignerLeaf } from "@pp/bridge-spec/aztec/register-signer"
import { derive, publicInput } from "@pp/tee-policy/constrained"
import type { TxEffectsAtAnchorHints } from "@pp/tee-policy/hints"
import { verifyBlockHeaderInArchive, verifyL1ToL2MessageMembership } from "@pp/tee-policy/membership"
import type { ArchiveWitness, RegistrationWitness, SpentNote } from "@pp/tee-policy/policy-signer"
import { oneS1, s1Signer } from "@pp/tee-policy/s1"
import { toTxEffectHintData } from "@pp/tee-policy/tx-effect-hint"
import { verifyAndDecodeTxEffectsAtAnchor } from "@pp/tee-policy/verify-and-decode-tx-effects"
import type { Address, PublicClient } from "viem"
import { receiptFor } from "../../chain/tx-effect"
import { fail } from "./errors"
import { isField, WORD } from "./ranges"
import { registrationMessageOf } from "./tee-registry"

export type CreationNode = Pick<
	AztecNode,
	| "getTxReceipt"
	| "getBlockData"
	| "getTxEffectMembershipWitness"
	| "getBlockHashMembershipWitnessAtArchive"
	| "getL1ToL2MessageMembershipWitness"
>

/** What the node proves against: a copy of the anchor, its archive, and its own hash. */
async function atOf(anchor: BlockHeader) {
	const header = BlockHeader.fromBuffer(anchor.toBuffer())
	return {
		anchor: publicInput(header, "the anchor the client simulated its spend at"),
		header,
		archive: publicInput(header.lastArchive.root, "the anchor's archive"),
		hash: await header.hash(),
	}
}

type At = Awaited<ReturnType<typeof atOf>>

const checked = <T>(p: Promise<T>): Promise<T> => p.catch(() => fail("NODE_INCONSISTENT"))

/** The header of block `hash`; `undefined` when the node has none, refused unless it hashes to `hash`. */
async function headerOf(node: CreationNode, hash: BlockHash): Promise<BlockHeader | undefined> {
	const data = await node.getBlockData({ hash })
	if (!data) return undefined
	return (await data.header.hash()).equals(hash) ? data.header : fail("NODE_INCONSISTENT")
}

/** `header`'s witness in the anchor's archive, folded to it; `undefined` when the node finds no such block there. */
async function archived(node: CreationNode, at: At, header: BlockHeader) {
	const witness = await node.getBlockHashMembershipWitnessAtArchive({ archive: at.archive }, await header.hash())
	if (!witness) return undefined
	// A block's only archive leaf is its number; the verifier would fold the header at whatever leaf the witness names.
	if (witness.leafIndex !== BigInt(header.getBlockNumber())) return fail("NODE_INCONSISTENT")
	return { witness, header: await checked(verifyBlockHeaderInArchive(header, witness, at.archive)) }
}

/** T0's effect, proven in the anchor block or a block of its archive, as the policy proves it. */
async function txAt(node: CreationNode, at: At, t0: TxHash): Promise<{ tx: TxEffectsAtAnchorHints; effect: TxEffect }> {
	const r = await receiptFor(node, t0)
	const effect = r?.txEffect
	if (!effect || !r.blockHash || r.blockNumber === undefined) return fail("NOT_IN_ANCHOR")
	const inAnchor = r.blockHash.equals(at.hash)
	const header = inAnchor ? at.header : ((await headerOf(node, r.blockHash)) ?? fail("NODE_INCONSISTENT"))
	if (header.getBlockNumber() !== r.blockNumber) return fail("NODE_INCONSISTENT")
	const witness = inAnchor ? undefined : ((await archived(node, at, header)) ?? fail("NOT_IN_ANCHOR")).witness
	const w = await node.getTxEffectMembershipWitness(t0)
	if (w?.blockNumber !== r.blockNumber) return fail("NODE_INCONSISTENT")
	const tx: TxEffectsAtAnchorHints = {
		anchorRelation: witness ? { kind: "txBlockIsAncestorOfAnchor", archiveMembershipWitness: witness } : { kind: "txBlockIsAnchor" },
		txEffectsHints: {
			txBlockHeader: header,
			txEffect: await toTxEffectHintData(effect),
			leafIndex: w.leafIndex,
			siblingPath: w.siblingPath.toFields(),
		},
	}
	await checked(verifyAndDecodeTxEffectsAtAnchor(tx, at.anchor))
	return { tx, effect }
}

/** T0's effect hints at `anchor`, as {@link creationOf} proves them; exported for the stack harness. */
export async function creationTxAt(node: CreationNode, t0: TxHash, anchor: BlockHeader): Promise<TxEffectsAtAnchorHints> {
	return (await txAt(node, await atOf(anchor), t0)).tx
}

/** T0's one S1 for `core`, and the key that signed it. */
async function creatingS1(effect: TxEffect, core: LinkCore) {
	const found = await oneS1(effect.privateLogs, core.token)
	if ("problem" in found) return fail("S1_INVALID")
	const signer = s1Signer(found.s1) ?? fail("S1_INVALID")
	if (BigInt(found.s1.linkHash) !== BigInt(linkHashV1(core))) return fail("S1_INVALID")
	return { s1: found.s1, signer }
}

/**
 * The signer's `register_signer` leaf in the L1→L2 tree of the block before the anchor, proven in the anchor's archive:
 * the tree only grows, and a key registered in the anchor block itself only counts from the next, so this is the latest
 * block that can prove it.
 */
async function registrationAt(
	node: CreationNode,
	reader: Pick<PublicClient, "readContract">,
	at: At,
	core: LinkCore,
	signer: { publicKey: Buffer; address: string },
): Promise<RegistrationWitness> {
	const { key, index } = await registrationMessageOf(reader, core.teeRegistry, signer.address as Address)
	if (!WORD.test(key) || !isField(BigInt(key))) return fail("NODE_INCONSISTENT")
	// The registry keeps the message it sent; one for another link or key does not register this signer here.
	if ((await registerSignerLeaf(core, signer.publicKey, index)).toBigInt() !== BigInt(key)) return fail("SIGNER_UNREGISTERED")
	const number = BlockNumber(at.header.getBlockNumber() - 1)
	const named = (await node.getBlockData({ number }))?.header ?? fail("NODE_INCONSISTENT")
	if (named.getBlockNumber() !== number) return fail("NODE_INCONSISTENT")
	// A block of that number the archive does not hold is on another branch than the anchor.
	const last = (await archived(node, at, named)) ?? fail("NODE_INCONSISTENT")
	const message = Fr.fromHexString(key)
	const found = (await node.getL1ToL2MessageMembershipWitness({ hash: await named.hash() }, message)) ?? fail("MESSAGE_NOT_IN_ANCHOR")
	if (found[0] !== index) return fail("NODE_INCONSISTENT")
	const leaf = MembershipWitness.fromSiblingPath(index, found[1])
	const root = derive(last.header, (h) => h.state.l1ToL2MessageTree.root)
	await checked(verifyL1ToL2MessageMembership(message, leaf, root))
	return { archive: { header: named, siblingPath: last.witness.siblingPath }, leaf }
}

/**
 * The `creation` hints of a note transaction `t0` created, for a spend whose request is anchored at `anchor`: T0's
 * effect proven in the anchor block or a block of its archive, the registration of the key that signed T0's one S1 for
 * `core` in the L1→L2 tree of the archive's last block, and that S1's anchor proven in the archive.
 *
 * The anchor rule: the anchor's archive holds only earlier blocks, so T0 must be the anchor block or earlier, and T0's
 * S1 anchor and its signer's registration strictly earlier. The key's registration is read on L1 at the reader's latest
 * block, so a key whose message the registry replaced since is refused here although an older one would prove.
 * @throws ValidityRequestError `NOT_IN_ANCHOR`, for a genesis anchor too; `S1_INVALID` when T0 published not exactly
 *   one well-formed S1 for `core`, or its signature recovers no key; `SIGNER_UNREGISTERED`; `MESSAGE_NOT_IN_ANCHOR`
 *   when the registration is not in the archive's last block; `NODE_INCONSISTENT`; a failed read throws as the node or
 *   reader does
 */
export async function creationOf(
	node: CreationNode,
	reader: Pick<PublicClient, "readContract">,
	core: LinkCore,
	t0: TxHash,
	anchor: BlockHeader,
): Promise<SpentNote["creation"]> {
	const link = { ...core }
	const at = await atOf(anchor)
	// Genesis has no transaction and no earlier block to hold a registration.
	if (at.header.getBlockNumber() === 0) return fail("NOT_IN_ANCHOR")
	const { tx, effect } = await txAt(node, at, t0)
	const { s1, signer } = await creatingS1(effect, link)
	const reg = await registrationAt(node, reader, at, link, signer)
	const s1Header = (await headerOf(node, BlockHash.fromString(s1.anchorBlockHash))) ?? fail("NOT_IN_ANCHOR")
	const s1Witness = (await archived(node, at, s1Header)) ?? fail("NOT_IN_ANCHOR")
	const s1Anchor: ArchiveWitness = { header: s1Header, siblingPath: s1Witness.witness.siblingPath }
	return { tx, reg, s1Anchor }
}
