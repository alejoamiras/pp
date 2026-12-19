import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { MembershipWitness } from "@aztec-labs/foundation/trees"
import { BlockHash } from "@aztec-labs/stdlib/block"
import type { AztecNode } from "@aztec-labs/stdlib/interfaces/client"
import { type BlockHeader, type TxEffect, TxHash } from "@aztec-labs/stdlib/tx"
import { decodeValidityLogsV1, type LinkCore, type ValidityV1, validityDigestV1, validitySiloedTagV1 } from "@pp/bridge-spec/aztec"
import { derive, publicInput } from "@pp/tee-policy/constrained"
import { assertIsFrozenTip, verifyBlockHeaderInArchive, verifyL1ToL2MessageMembership } from "@pp/tee-policy/membership"
import type { ArchiveWitness, RegistrationWitness, SettleRequestV2 } from "@pp/tee-policy/policy-signer"
import { toTxEffectHintData } from "@pp/tee-policy/tx-effect-hint"
import { verifyTxEffectInBlock } from "@pp/tee-policy/verify-and-decode-tx-effects"
import { type Address, type Hex, parseAbi, type PublicClient, recoverAddress } from "viem"
import { receiptFor } from "../chain/tx-effect"
import type { ClientDeployment } from "./deployment"
import type { ExitPin } from "./exits"
import { exitMessageHash, type ProvenArchive, provenArchiveAt, viewAt } from "./exits-chain"
import type { ExitTicket } from "./types"

const SETTLE_REQUEST_FAILURES = [
	/** The node has no mined effect for the ticket's transaction. */
	"TX_NOT_FOUND",
	/** The message at the ticket's index in T's proven effect is not the ticket's message. */
	"MESSAGE_MISMATCH",
	/** The transaction's block is not in the proven archive: its checkpoint is not proven yet. */
	"NOT_IN_ARCHIVE",
	/** No log under the token's S1 tag is in the transaction. */
	"S1_MISSING",
	/** The logs under the tag split into two complete S1s. */
	"S1_MANY",
	/** The logs under the tag are not one S1, nor two complete ones. */
	"S1_MALFORMED",
	/** S1's signature is not in the form the portal recovers (`v ∈ {27, 28}`, `s ≤ n/2`), or recovers no key. */
	"S1_INVALID",
	/** S1's anchor block is unknown to the node or not in the proven archive. */
	"ANCHOR_NOT_IN_ARCHIVE",
	/** The enclave registry holds no registration message for the key that signed S1. */
	"SIGNER_UNREGISTERED",
	/** The signer's registration message is not in the L1→L2 tree of the proven archive's last block yet. */
	"REGISTRATION_NOT_IN_ARCHIVE",
	/**
	 * The node's answers contradict each other or the chain, or a witness it gave does not fold to the root it is for.
	 * A node that withholds the registration's leaf yields `REGISTRATION_NOT_IN_ARCHIVE` instead: only liveness is lost.
	 */
	"NODE_INCONSISTENT",
] as const

export type SettleRequestFailure = (typeof SETTLE_REQUEST_FAILURES)[number]

/** Why a settle request could not be built from what the chains hold. */
export class SettleRequestError extends Error {
	constructor(readonly code: SettleRequestFailure) {
		super(`settle request: ${code}`)
		this.name = "SettleRequestError"
	}
}

export type SettleRequestNode = Pick<
	AztecNode,
	| "getTxReceipt"
	| "getBlockData"
	| "getTxEffectMembershipWitness"
	| "getBlockHashMembershipWitnessAtArchive"
	| "getL1ToL2MessageMembershipWitness"
>

export type SettleRequestContext = { deployment: ClientDeployment; reader: Pick<PublicClient, "request">; node: SettleRequestNode }

/** The settle request's parts that need no S1, and T's effect the rest are read from. */
export type SettlePublicParts = Pick<SettleRequestV2, "core" | "checkpointNumber" | "archiveRoot" | "tx" | "indexInTx"> & {
	effect: TxEffect
}

const REGISTRY_READS = parseAbi([
	"function L2_RECIPIENT() view returns (bytes32)",
	"function $registrationMessages(address) view returns (bytes32 key, uint256 index)",
])

const fail = (code: SettleRequestFailure): never => {
	throw new SettleRequestError(code)
}

/** `p`, a check of the policy's verifiers on what the node gave, with its failure read as the node's. */
const checked = <T>(p: Promise<T>): Promise<T> => p.catch(() => fail("NODE_INCONSISTENT"))

/** The proven archive root the request names, as the policy's verifiers take a root. */
const provenRoot = (hex: Hex) => publicInput(Fr.fromHexString(hex), "the proven archive read from L1 at the pin")

type ProvenRoot = ReturnType<typeof provenRoot>

/** The header of block `hash`; `missing` when the node has no such block, refused unless it hashes to `hash`. */
async function headerOf(node: SettleRequestNode, hash: BlockHash, missing: SettleRequestFailure): Promise<BlockHeader> {
	const data = await node.getBlockData({ hash })
	if (!data) return fail(missing)
	return (await data.header.hash()).equals(hash) ? data.header : fail("NODE_INCONSISTENT")
}

/** The node's witness of `header` in the archive `root`, folded to it; `missing` when the node finds no such block there. */
async function archived(node: SettleRequestNode, root: ProvenRoot, header: BlockHeader, missing: SettleRequestFailure) {
	const witness = await node.getBlockHashMembershipWitnessAtArchive({ archive: root }, await header.hash())
	if (!witness) return fail(missing)
	if (witness.leafIndex !== BigInt(header.getBlockNumber())) return fail("NODE_INCONSISTENT")
	return { witness, header: await checked(verifyBlockHeaderInArchive(header, witness, root)) }
}

const witnessOf = async (...args: Parameters<typeof archived>): Promise<ArchiveWitness> => ({
	header: args[2],
	siblingPath: (await archived(...args)).witness.siblingPath,
})

/** The deployment's link, with the registry's Aztec recipient read at `at`. */
async function linkCoreAt(c: SettleRequestContext, at: ExitPin, teeRegistry: Address): Promise<LinkCore> {
	const d = c.deployment
	const teeL2Recipient = (await viewAt(c, at, teeRegistry, REGISTRY_READS, "L2_RECIPIENT")) as Hex
	return {
		chainId: BigInt(d.chainId),
		rollupVersion: d.rollupVersion,
		teeRegistry,
		teeL2Recipient,
		hub: d.hub as Hex,
		token: d.token as Hex,
		portal: d.portal,
	}
}

/**
 * What a settle request for `t` holds before S1: the link, the proven checkpoint and archive at `at`, and T's effect
 * proven into that archive with the ticket's message at its index. Nothing here is checked against S1.
 * @throws SettleRequestError `TX_NOT_FOUND`, `MESSAGE_MISMATCH`, `NOT_IN_ARCHIVE`, `NODE_INCONSISTENT`
 */
export async function settlePublicParts(c: SettleRequestContext, t: ExitTicket, at: ExitPin): Promise<SettlePublicParts & ProvenArchive> {
	const proven = await provenArchiveAt(c, at)
	const asked = TxHash.fromString(t.l2TxHash)
	const r = await receiptFor(c.node, asked)
	const effect = r?.txEffect
	if (!effect || !r.blockHash || r.blockNumber === undefined) return fail("TX_NOT_FOUND")
	const header = await headerOf(c.node, r.blockHash, "NODE_INCONSISTENT")
	if (header.getBlockNumber() !== r.blockNumber) return fail("NODE_INCONSISTENT")
	const block = await archived(c.node, provenRoot(proven.archiveRoot), header, "NOT_IN_ARCHIVE")
	const w = await c.node.getTxEffectMembershipWitness(asked)
	if (w?.blockNumber !== r.blockNumber) return fail("NODE_INCONSISTENT")
	const txEffectsHints = {
		txBlockHeader: header,
		txEffect: await toTxEffectHintData(effect),
		leafIndex: w.leafIndex,
		siblingPath: w.siblingPath.toFields(),
	}
	const proved = await checked(verifyTxEffectInBlock(txEffectsHints, block.header))
	if (!proved.l2ToL1Msgs[t.messageIndexInTx]?.equals(exitMessageHash(c.deployment, t))) return fail("MESSAGE_MISMATCH")
	return {
		...proven,
		core: await linkCoreAt(c, at, proven.teeRegistry),
		tx: { archiveMembershipWitness: block.witness, txEffectsHints },
		indexInTx: t.messageIndexInTx,
		effect,
	}
}

/** The S1 `logs` are, when they are exactly one for `token`. */
const oneS1 = (logs: readonly bigint[][], token: Hex): Promise<ValidityV1 | undefined> =>
	decodeValidityLogsV1(logs, token).catch(() => undefined)

/**
 * The one S1 a transaction published for `token`, from its private logs. Logs under the tag that split into two
 * complete S1s are two; anything else that is not one S1 is malformed.
 * @throws SettleRequestError `S1_MISSING`, `S1_MANY`, `S1_MALFORMED`
 */
export async function s1In(effect: Pick<TxEffect, "privateLogs">, token: Hex): Promise<ValidityV1> {
	const tag = await validitySiloedTagV1(token)
	const under = effect.privateLogs.map((l) => l.getEmittedFields().map((f) => f.toBigInt())).filter((l) => l[0] === tag)
	if (under.length === 0) return fail("S1_MISSING")
	const s1 = await oneS1(under, token)
	if (s1) return s1
	for (let n = 1; n < under.length; n++) {
		if (!(await oneS1(under.slice(0, n), token))) continue
		for (let m = n + 1; m <= under.length; m++) if (await oneS1(under.slice(n, m), token)) return fail("S1_MANY")
	}
	return fail("S1_MALFORMED")
}

/** secp256k1's n/2: `ECDSA.recover` refuses a larger `s`, the malleated twin of a valid signature. */
const HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n

/** Whether `sig` is 65 bytes `r ‖ s ‖ v` with `v ∈ {27, 28}` and `s ≤ n/2`, the only form the portal recovers. */
const canonical = (sig: Hex): boolean => /^0x[0-9a-f]{128}(1b|1c)$/i.test(sig) && BigInt(`0x${sig.slice(66, 130)}`) <= HALF_N

/** The address of the key that signed S1; S1's own `signer` field is unsigned, so it is never read. */
async function signerOf(s1: ValidityV1): Promise<Address> {
	if (!canonical(s1.signature)) return fail("S1_INVALID")
	return recoverAddress({ hash: validityDigestV1(s1), signature: s1.signature }).catch(() => fail("S1_INVALID"))
}

/**
 * The tip of the archive `root`: the node names it, and it is proven to be the archive's right-most leaf, so the
 * L1→L2 tree it commits to is the archive's.
 */
async function tipOf(node: SettleRequestNode, root: ProvenRoot) {
	const named = (await node.getBlockData({ archive: root }))?.header ?? fail("NODE_INCONSISTENT")
	const { witness } = await archived(node, root, named, "NODE_INCONSISTENT")
	return { witness, header: await checked(assertIsFrozenTip(root, named, witness)) }
}

/** The registration message of the key that signed S1, in the L1→L2 tree of the archive's tip. */
async function registrationOf(c: SettleRequestContext, at: ExitPin, proven: ProvenArchive, s1: ValidityV1): Promise<RegistrationWitness> {
	const signer = await signerOf(s1)
	const [key, index] = (await viewAt(c, at, proven.teeRegistry, REGISTRY_READS, "$registrationMessages", [signer])) as [Hex, bigint]
	if (BigInt(key) === 0n) return fail("SIGNER_UNREGISTERED")
	const tip = await tipOf(c.node, provenRoot(proven.archiveRoot))
	const message = Fr.fromHexString(key)
	const found = await c.node.getL1ToL2MessageMembershipWitness({ hash: await tip.header.hash() }, message)
	if (!found) return fail("REGISTRATION_NOT_IN_ARCHIVE")
	if (found[0] !== index) return fail("NODE_INCONSISTENT")
	const leaf = MembershipWitness.fromSiblingPath(index, found[1])
	await checked(
		verifyL1ToL2MessageMembership(
			message,
			leaf,
			derive(tip.header, (h) => h.state.l1ToL2MessageTree.root),
		),
	)
	return { archive: { header: tip.header, siblingPath: tip.witness.siblingPath }, leaf }
}

/**
 * The settle request for `t` against the proven archive at `at`: its public parts, then T's one S1 under the
 * token's tag, S1's anchor block in the archive and its signer's registration in the archive's last block.
 * @throws SettleRequestError for each part that cannot be built, named by its code
 */
export async function settleRequestFor(c: SettleRequestContext, t: ExitTicket, at: ExitPin): Promise<SettleRequestV2> {
	const { effect, teeRegistry, ...parts } = await settlePublicParts(c, t, at)
	const s1 = await s1In(effect, parts.core.token)
	const root = provenRoot(parts.archiveRoot)
	const anchorHeader = await headerOf(c.node, BlockHash.fromString(s1.anchorBlockHash), "ANCHOR_NOT_IN_ARCHIVE")
	const anchor = await witnessOf(c.node, root, anchorHeader, "ANCHOR_NOT_IN_ARCHIVE")
	return { ...parts, anchor, reg: await registrationOf(c, at, { ...parts, teeRegistry }, s1) }
}
