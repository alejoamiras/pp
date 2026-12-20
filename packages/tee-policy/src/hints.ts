// SPDX-License-Identifier: Apache-2.0
// Copied from Oxide (github.com/aztec-labs-eng/oxide) commit 65a5c813, Apache-2.0, yarn-project/oxide-lib-tee/src/types.ts.
// Changed: only the tx-effect hints, the membership-witness schemas and the helpers they use are kept; file name,
// imports and formatting; an eslint directive became a plain comment; `membershipWitnessSchema` is exported and refuses a
// leaf index past its tree; a tx's block header parses through `BlockHeaderSchema`, which refuses words no hash takes;
// a tx's leaf index is a decimal held to its tree's digits, then to the tree.

import { Fr } from "@aztec-labs/aztec.js/fields"
import { MIN_TX_BLOB_FIELDS } from "@aztec-labs/blob-lib/encoding"
import {
	ARCHIVE_HEIGHT,
	BLOBS_PER_CHECKPOINT,
	FIELDS_PER_BLOB,
	MAX_L2_TO_L1_MSGS_PER_TX,
	MAX_NOTE_HASHES_PER_TX,
	MAX_NULLIFIERS_PER_TX,
	MAX_PRIVATE_LOGS_PER_TX,
	NULLIFIER_TREE_HEIGHT,
	PRIVATE_LOG_SIZE_IN_FIELDS,
} from "@aztec-labs/constants"
import { schemas, zodFor } from "@aztec-labs/foundation/schemas"
import { MembershipWitness, SiblingPath } from "@aztec-labs/foundation/trees"
import { NullifierLeafPreimage, NullifierMembershipWitness } from "@aztec-labs/stdlib/trees"
import type { BlockHeader } from "@aztec-labs/stdlib/tx"

import { z } from "zod"
import { BlockHeaderSchema, decimalOf } from "./header"

// ---------------------------------------------------------------------------
// Zod schema helpers used to encode the types below for the enclave RPC.
// Composed with `jsonStringify` (operator) and `jsonParseWithSchema` /
// `parseAsync` (enclave) from `@aztec-labs/foundation/json-rpc`.
// ---------------------------------------------------------------------------

// Checks that an array has less than `max` elements or exactly `max` elements if `exact` is provided.
//
// Without this a crafted request with a huge array of invalid entries would otherwise make Zod build one issue per
// element — an amplification vector that could crash the enclave.
export function boundedArray<T extends z.ZodTypeAny>(element: T, max: number, field: string, opts?: { exact?: boolean }) {
	return z.preprocess(
		(value) => {
			if (Array.isArray(value) && value.length > max) {
				throw new Error(`${field} has ${value.length} entries, exceeds max ${max}`)
			}
			return value
		},
		// The guard above rejects oversized input before this runs.
		opts?.exact ? z.array(element).length(max) : z.array(element),
	)
}

const LEAF_INDEX_BYTES = 32
const VECTOR_COUNT_BYTES = 4

function base64CharsFor(bytes: number): number {
	return 4 * Math.ceil(bytes / 3)
}

function boundedBytes(expectedBytes: number, maxChars: number, charUnit: string, field: string) {
	return (value: unknown) => {
		if (typeof value === "string" && value.length > maxChars) {
			throw new Error(`${field} is ${value.length} ${charUnit} chars, exceeds max ${maxChars}`)
		}
		const data = (value as { data?: unknown } | null | undefined)?.data
		if (Array.isArray(data) && data.length > expectedBytes) {
			throw new Error(`${field} has ${data.length} bytes, exceeds max ${expectedBytes}`)
		}
		return value
	}
}

function fixedSizeBufferSchema(expectedBytes: number, field: string) {
	return z
		.preprocess(boundedBytes(expectedBytes, base64CharsFor(expectedBytes), "base64", field), schemas.Buffer)
		.refine((buf) => buf.length === expectedBytes, `${field} must be exactly ${expectedBytes} bytes`)
}

export const membershipWitnessSchema = <N extends number>(height: N, field: string) =>
	fixedSizeBufferSchema(LEAF_INDEX_BYTES + height * Fr.SIZE_IN_BYTES, field)
		.transform((buf) => MembershipWitness.fromBuffer(buf, height))
		.refine((w) => w.leafIndex < 2n ** BigInt(height), `${field} leaf index must be below 2^${height}`)

const siblingPathSchema = <N extends number>(height: N, field: string) =>
	fixedSizeBufferSchema(VECTOR_COUNT_BYTES + height * Fr.SIZE_IN_BYTES, field)
		.refine(
			(buf) => buf.length >= VECTOR_COUNT_BYTES && buf.readUInt32BE(0) === height,
			`${field} must declare exactly ${height} entries`,
		)
		.transform((buf) => SiblingPath.fromBuffer(buf) as SiblingPath<N>)

export const nullifierMembershipWitnessSchema = z
	.object({
		index: schemas.BigInt,
		leafPreimage: NullifierLeafPreimage.schema,
		siblingPath: siblingPathSchema(NULLIFIER_TREE_HEIGHT, "nullifierMembershipWitness.siblingPath"),
	})
	.transform(({ index, leafPreimage, siblingPath }) => new NullifierMembershipWitness(index, leafPreimage, siblingPath))

export const archiveMembershipWitnessSchema = membershipWitnessSchema(ARCHIVE_HEIGHT, "archiveMembershipWitness")

// ---------------------------------------------------------------------------
// Types + their schemas.
// ---------------------------------------------------------------------------

/** Deepest leaf of a block's tx effects tree: a whole checkpoint of minimum-size txs, paired greedily. */
export const MAX_TX_EFFECTS_TREE_DEPTH = Math.ceil(Math.log2((BLOBS_PER_CHECKPOINT * FIELDS_PER_BLOB) / MIN_TX_BLOB_FIELDS))
const TX_EFFECTS_LEAVES = 2n ** BigInt(MAX_TX_EFFECTS_TREE_DEPTH)

/**
 * The effects of a tx as the wallet sends them to the enclave. The enclave does not read the public data writes, the
 * public logs and the contract class logs, so the wallet sends only their category hashes.
 */
export interface TxEffectHintData {
	/** Encoded tx start marker. It holds the revert code and the count of each category. */
	txStartMarker: Fr
	txHash: Fr
	transactionFee: Fr
	noteHashes: Fr[]
	nullifiers: Fr[]
	l2ToL1Msgs: Fr[]
	/** The fields of each private log. */
	privateLogs: Fr[][]
	/** Category hash of the public data writes. */
	publicDataWritesHash: Fr
	/** Category hash of the public logs. */
	publicLogsHash: Fr
	/** Category hash of the contract class logs. */
	contractClassLogHash: Fr
}

export const TxEffectHintDataSchema = zodFor<TxEffectHintData>()(
	z.object({
		txStartMarker: schemas.Fr,
		txHash: schemas.Fr,
		transactionFee: schemas.Fr,
		noteHashes: boundedArray(schemas.Fr, MAX_NOTE_HASHES_PER_TX, "noteHashes"),
		nullifiers: boundedArray(schemas.Fr, MAX_NULLIFIERS_PER_TX, "nullifiers"),
		l2ToL1Msgs: boundedArray(schemas.Fr, MAX_L2_TO_L1_MSGS_PER_TX, "l2ToL1Msgs"),
		privateLogs: boundedArray(
			boundedArray(schemas.Fr, PRIVATE_LOG_SIZE_IN_FIELDS, "privateLog"),
			MAX_PRIVATE_LOGS_PER_TX,
			"privateLogs",
		),
		publicDataWritesHash: schemas.Fr,
		publicLogsHash: schemas.Fr,
		contractClassLogHash: schemas.Fr,
	}),
)

/** Hints proving that a tx with the given effects is a leaf of the tx block's tx effects tree. */
export interface TxEffectsHints {
	/** Header of the block containing the target tx. */
	txBlockHeader: BlockHeader
	/** Effects of the tx. */
	txEffect: TxEffectHintData
	/** Index of the tx's leaf at its own depth of the unbalanced tx effects tree. */
	leafIndex: bigint
	/** Sibling path from the leaf to `txBlockHeader.txEffectsTreeRoot`, leaf level first. */
	siblingPath: Fr[]
}

export const TxEffectsHintsSchema = zodFor<TxEffectsHints>()(
	z.object({
		txBlockHeader: BlockHeaderSchema,
		txEffect: TxEffectHintDataSchema,
		leafIndex: decimalOf(String(TX_EFFECTS_LEAVES - 1n).length)
			.transform(BigInt)
			.refine((i) => i < TX_EFFECTS_LEAVES, "a tx's leaf index is past its tree"),
		siblingPath: boundedArray(schemas.Fr, MAX_TX_EFFECTS_TREE_DEPTH, "siblingPath"),
	}),
)

/** Relation of the tx block to the anchor block, carrying the proof material that relation requires. */
export type TxBlockAnchorRelation =
	| { kind: "txBlockIsAnchor" }
	| {
			kind: "txBlockIsAncestorOfAnchor"
			/** Merkle proof that the tx block's hash is a leaf in the anchor block's `lastArchive`. */
			archiveMembershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>
	  }

/** Hints for proving that a tx's effects are in the anchor block or one of its ancestors. */
export interface TxEffectsAtAnchorHints {
	anchorRelation: TxBlockAnchorRelation
	txEffectsHints: TxEffectsHints
}

export const TxEffectsAtAnchorHintsSchema = zodFor<TxEffectsAtAnchorHints>()(
	z.object({
		anchorRelation: z.discriminatedUnion("kind", [
			z.object({ kind: z.literal("txBlockIsAnchor") }),
			z.object({
				kind: z.literal("txBlockIsAncestorOfAnchor"),
				archiveMembershipWitness: archiveMembershipWitnessSchema,
			}),
		]),
		txEffectsHints: TxEffectsHintsSchema,
	}),
)

/** Hints for proving that a tx's effects are in a block whose hash is a leaf in some archive root.
 *  The archive root itself is supplied by the consumer (e.g. `WithdrawalFinalizationInput.archiveRoot`);
 *  the witness here is checked against that root. */
export interface ArchivedTxEffectsHints {
	/**
	 * Merkle proof that the tx block's hash is a leaf in the consumer-supplied archive root.
	 */
	archiveMembershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>

	txEffectsHints: TxEffectsHints
}

export const ArchivedTxEffectsHintsSchema = zodFor<ArchivedTxEffectsHints>()(
	z.object({
		archiveMembershipWitness: archiveMembershipWitnessSchema,
		txEffectsHints: TxEffectsHintsSchema,
	}),
)
