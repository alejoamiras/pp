import type { ARCHIVE_HEIGHT } from "@aztec-labs/constants"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { MembershipWitness } from "@aztec-labs/foundation/trees"
import { BlockHash } from "@aztec-labs/stdlib/block"
import type { AztecNode } from "@aztec-labs/stdlib/interfaces/client"
import { type BlockHeader, type TxEffect, TxHash } from "@aztec-labs/stdlib/tx"
import { decodeValidityLogsV1, type LinkCore, type ValidityV1, validitySiloedTagV1 } from "@pp/bridge-spec/aztec"
import type { ArchiveWitness, RegistrationWitness, SettleRequestV2 } from "@pp/tee-policy/policy-signer"
import { toTxEffectHintData } from "@pp/tee-policy/tx-effect-hint"
import { type Address, type Hex, parseAbi, type PublicClient } from "viem"
import { receiptFor } from "../chain/tx-effect"
import type { ClientDeployment } from "./deployment"
import type { ExitPin } from "./exits"
import { exitMessageHash, type ProvenArchive, provenArchiveAt, viewAt } from "./exits-chain"
import type { ExitTicket } from "./types"

const SETTLE_REQUEST_FAILURES = [
	/** The node has no mined effect for the ticket's transaction. */
	"TX_NOT_FOUND",
	/** The effect's message at the ticket's index is not the ticket's message. */
	"MESSAGE_MISMATCH",
	/** The transaction's block is not in the proven archive: its checkpoint is not proven yet. */
	"NOT_IN_ARCHIVE",
	/** No log under the token's S1 tag is in the transaction. */
	"S1_MISSING",
	/** The logs under the tag hold one S1 and then the start of another. */
	"S1_MANY",
	/** The logs under the tag do not decode to S1s. */
	"S1_MALFORMED",
	/** S1's anchor block is not in the proven archive. */
	"ANCHOR_NOT_IN_ARCHIVE",
	/** The enclave registry holds no registration message for S1's signer. */
	"SIGNER_UNREGISTERED",
	/** The signer's registration message is not in the L1→L2 tree of the proven archive's last block yet. */
	"REGISTRATION_NOT_IN_ARCHIVE",
	/** The node's answers contradict each other or the chain. */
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

/** The header of block `hash`, refused unless it hashes to it. */
async function headerOf(node: SettleRequestNode, hash: BlockHash): Promise<BlockHeader> {
	const data = await node.getBlockData({ hash })
	return data && (await data.header.hash()).equals(hash) ? data.header : fail("NODE_INCONSISTENT")
}

/** The node's witness of `header` in the archive `root`; `missing` when it finds no such block there. */
async function archived(
	node: SettleRequestNode,
	root: Fr,
	header: BlockHeader,
	missing: SettleRequestFailure,
): Promise<MembershipWitness<typeof ARCHIVE_HEIGHT>> {
	const w = await node.getBlockHashMembershipWitnessAtArchive({ archive: root }, await header.hash())
	if (!w) return fail(missing)
	return w.leafIndex === BigInt(header.getBlockNumber()) ? w : fail("NODE_INCONSISTENT")
}

const witnessOf = async (...args: Parameters<typeof archived>): Promise<ArchiveWitness> => ({
	header: args[2],
	siblingPath: (await archived(...args)).siblingPath,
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
	if (!effect.l2ToL1Msgs[t.messageIndexInTx]?.equals(exitMessageHash(c.deployment, t))) return fail("MESSAGE_MISMATCH")
	const header = await headerOf(c.node, r.blockHash)
	if (header.getBlockNumber() !== r.blockNumber) return fail("NODE_INCONSISTENT")
	const archiveMembershipWitness = await archived(c.node, Fr.fromHexString(proven.archiveRoot), header, "NOT_IN_ARCHIVE")
	const w = await c.node.getTxEffectMembershipWitness(asked)
	if (w?.blockNumber !== r.blockNumber || !w.root.equals(header.txEffectsTreeRoot)) return fail("NODE_INCONSISTENT")
	return {
		...proven,
		core: await linkCoreAt(c, at, proven.teeRegistry),
		tx: {
			archiveMembershipWitness,
			txEffectsHints: {
				txBlockHeader: header,
				txEffect: await toTxEffectHintData(effect),
				leafIndex: w.leafIndex,
				siblingPath: w.siblingPath.toFields(),
			},
		},
		indexInTx: t.messageIndexInTx,
		effect,
	}
}

/** The S1 `logs` are, when they are exactly one for `token`. */
const oneS1 = (logs: readonly bigint[][], token: Hex): Promise<ValidityV1 | undefined> =>
	decodeValidityLogsV1(logs, token).catch(() => undefined)

/**
 * The one S1 a transaction published for `token`, from its private logs. Logs under the tag that split into one S1
 * followed by the start of another are two; anything else that is not one S1 is malformed.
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

/** S1's signer's registration message, in the L1→L2 tree of the archive's last block. */
async function registrationOf(c: SettleRequestContext, at: ExitPin, proven: ProvenArchive, s1: ValidityV1): Promise<RegistrationWitness> {
	const [key, index] = (await viewAt(c, at, proven.teeRegistry, REGISTRY_READS, "$registrationMessages", [s1.signer])) as [Hex, bigint]
	if (BigInt(key) === 0n) return fail("SIGNER_UNREGISTERED")
	const root = Fr.fromHexString(proven.archiveRoot)
	// Proving the header into the archive is what authenticates it; the node only names the block.
	const last = (await c.node.getBlockData({ archive: root }))?.header ?? fail("NODE_INCONSISTENT")
	const archive = await witnessOf(c.node, root, last, "NODE_INCONSISTENT")
	const leaf = await c.node.getL1ToL2MessageMembershipWitness(last.getBlockNumber(), Fr.fromHexString(key))
	if (!leaf) return fail("REGISTRATION_NOT_IN_ARCHIVE")
	return leaf[0] === index ? { archive, leaf: MembershipWitness.fromSiblingPath(index, leaf[1]) } : fail("NODE_INCONSISTENT")
}

/**
 * The settle request for `t` against the proven archive at `at`: its public parts, then T's one S1 under the
 * token's tag, S1's anchor block in the archive and its signer's registration in the archive's last block.
 * @throws SettleRequestError for each part that cannot be built, named by its code
 */
export async function settleRequestFor(c: SettleRequestContext, t: ExitTicket, at: ExitPin): Promise<SettleRequestV2> {
	const { effect, teeRegistry, ...parts } = await settlePublicParts(c, t, at)
	const s1 = await s1In(effect, parts.core.token)
	const root = Fr.fromHexString(parts.archiveRoot)
	const anchor = await witnessOf(c.node, root, await headerOf(c.node, BlockHash.fromString(s1.anchorBlockHash)), "ANCHOR_NOT_IN_ARCHIVE")
	return { ...parts, anchor, reg: await registrationOf(c, at, { ...parts, teeRegistry }, s1) }
}
