/**
 * The schemas a policy request is parsed with, from the JSON `jsonStringify` (`@aztec-labs/foundation/json-rpc`)
 * writes. They check shape and size, and judge one rule only: a link core must be one `linkPreimageV1` takes. Every
 * other value is the policy's to judge. Every array is bounded, and every value these schemas name is taken only at its canonical length. The Aztec schemas reused whole,
 * `BlockHeader.schema` and the hints', bound their arrays but not their strings, so the transport bounds each request's
 * size.
 */
import {
	ARCHIVE_HEIGHT,
	L1_TO_L2_MSG_TREE_HEIGHT,
	MAX_L2_TO_L1_MSGS_PER_TX,
	MAX_NOTE_HASHES_PER_TX,
	MAX_NULLIFIERS_PER_TX,
} from "@aztec-labs/constants"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { schemas, zodFor } from "@aztec-labs/foundation/schemas"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { CompleteAddress } from "@aztec-labs/stdlib/contract"
import { PublicKeys } from "@aztec-labs/stdlib/keys"
import { BlockHeader } from "@aztec-labs/stdlib/tx"
import { type LinkCore, linkPreimageV1 } from "@pp/bridge-spec/aztec/link"
import { z } from "zod"
import { ArchivedTxEffectsHintsSchema, boundedArray, membershipWitnessSchema, TxEffectsAtAnchorHintsSchema } from "./hints"
import type {
	ArchiveWitness,
	CreatedNote,
	ExitEntry,
	InstancePreimage,
	LinkProof,
	RegistrationWitness,
	SettleRequestV2,
	SettleV2,
	SpentNote,
	AspLiveness,
	ValidityRequestV1,
} from "./policy-signer"

/** `[Field; MAX_DEPTH]` in `pp_hash::LabelPath`; a test pins it to `@pp/bridge-spec`'s `MAX_DEPTH`. */
export const LABEL_PATH_MAX_SIBLINGS = 19
/**
 * How many fields each preimage's constructor takes: the hub's `(token_class_id, l1_factory, asp_registry)`, and the
 * registry's three until its constructor also takes the ASP key and window.
 */
export const CONSTRUCTOR_ARGS = { hub: 3, aspRegistry: 3 } as const

const canonical = (bytes: number, field: string) =>
	z.string().regex(new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`), `${field} must be ${bytes} bytes of hex`)

const hex = (bytes: number, field: string) => canonical(bytes, field).transform((v) => v as `0x${string}`)
/** An L1 address in one form, lower-case, whatever case it arrives in: checksum parsers refuse mixed case they cannot verify. */
const address = (field: string) => canonical(20, field).transform((v) => v.toLowerCase() as `0x${string}`)
const word = (field: string) => hex(32, field)

// The Aztec schemas these pipe into take hex of any length, zero-padding a short one and ignoring bytes past the end.
const fr = canonical(32, "a field").pipe(schemas.Fr)
const fq = canonical(32, "an Fq").pipe(schemas.Fq)
const aztecAddress = canonical(32, "an Aztec address").pipe(AztecAddress.schema)
/** A decimal integer below 10^78, as `jsonStringify` writes a bigint; `schemas.BigInt` takes "" and negatives. */
const uint = z
	.string()
	.regex(/^(0|[1-9][0-9]{0,77})$/, "an integer must be decimal digits without a sign or leading zeros")
	.transform(BigInt)

/** Keys whose incoming viewing key is a Grumpkin point, as an address derivation adds it to one. */
export const PublicKeysSchema = z
	.object({ npkMHash: fr, ivpkM: canonical(64, "ivpkM").pipe(schemas.Point), ovpkMHash: fr, tpkMHash: fr, mspkMHash: fr, fbpkMHash: fr })
	.transform(PublicKeys.from)
	.refine((k) => k.ivpkM.isOnCurve(), "ivpkM is not a Grumpkin point")

export const CompleteAddressSchema = canonical(CompleteAddress.SIZE_IN_BYTES, "a complete address").pipe(CompleteAddress.schema)

const linkable = (core: LinkCore): boolean => {
	try {
		linkPreimageV1(core)
		return true
	} catch {
		return false
	}
}

/** A core is taken only when it is a link: `linkPreimageV1` refuses a zero chain id and an Aztec address that is zero
 * or not below the field modulus. */
export const LinkCoreSchema = zodFor<LinkCore>()(
	z
		.object({
			chainId: uint,
			rollupVersion: uint,
			teeRegistry: address("teeRegistry"),
			teeL2Recipient: word("teeL2Recipient"),
			hub: word("hub"),
			token: word("token"),
			portal: address("portal"),
		})
		.refine(linkable, "core is no link"),
)

const U64_LIMIT = 2n ** 64n
const U128_LIMIT = 2n ** 128n
const count = (n: number) => Number.isSafeInteger(n) && n >= 0

/**
 * A block header whose every word hashes: the timestamp a u64, the gas fees u128s and each number a count.
 * `BlockHeader.schema` takes any bigint and number there, and hashing one out of range throws.
 */
export const BlockHeaderSchema = BlockHeader.schema.refine((h) => {
	const g = h.globalVariables
	const trees = [
		h.lastArchive,
		h.state.l1ToL2MessageTree,
		h.state.partial.noteHashTree,
		h.state.partial.nullifierTree,
		h.state.partial.publicDataTree,
	]
	return (
		g.timestamp >= 0n &&
		g.timestamp < U64_LIMIT &&
		[g.gasFees.feePerDaGas, g.gasFees.feePerL2Gas].every((fee) => fee >= 0n && fee < U128_LIMIT) &&
		[g.blockNumber, g.slotNumber, ...trees.map((t) => t.nextAvailableLeafIndex)].every((n) => count(Number(n)))
	)
}, "a block header word is out of its range")

export const ArchiveWitnessSchema = zodFor<ArchiveWitness>()(
	z.object({
		header: BlockHeaderSchema,
		siblingPath: boundedArray(fr, ARCHIVE_HEIGHT, "archive siblingPath", { exact: true }).transform(
			(path) => path as ArchiveWitness["siblingPath"],
		),
	}),
)

export const L1ToL2WitnessSchema = membershipWitnessSchema(L1_TO_L2_MSG_TREE_HEIGHT, "l1ToL2Witness")

export const RegistrationWitnessSchema = zodFor<RegistrationWitness>()(
	z.object({ archive: ArchiveWitnessSchema, leaf: L1ToL2WitnessSchema }),
)

/** The portal pays only from a checkpoint from 1 on, and its checkpoint number is a uint256. */
const checkpoint = uint.refine((n) => n >= 1n && n < 2n ** 256n, "a checkpoint number is from 1 to 2^256 - 1")

export const SettleRequestV2Schema = zodFor<SettleRequestV2>()(
	z.object({
		core: LinkCoreSchema,
		checkpointNumber: checkpoint,
		archiveRoot: word("archiveRoot"),
		tx: ArchivedTxEffectsHintsSchema,
		indexInTx: z
			.number()
			.int()
			.min(0)
			.max(MAX_L2_TO_L1_MSGS_PER_TX - 1),
		anchor: ArchiveWitnessSchema,
		reg: RegistrationWitnessSchema,
	}),
)

/** The enclave's answer to a settle request: a 65-byte `r ‖ s ‖ v` signature over the co-signature's digest. */
export const SettleV2Schema = zodFor<SettleV2>()(
	z.object({ signature: hex(65, "signature"), exitId: word("exitId"), checkpointNumber: checkpoint }),
)

const instancePreimage = (args: number) =>
	zodFor<InstancePreimage>()(
		z.object({
			salt: fr,
			deployer: aztecAddress,
			contractClassId: fr,
			publicKeys: PublicKeysSchema,
			constructorArgs: boundedArray(fr, args, "constructorArgs", { exact: true }),
		}),
	)

const LinkProofSchema = zodFor<LinkProof>()(
	z.object({
		erc20: address("erc20"),
		metadata: z.object({ nameWord: word("nameWord"), symbolWord: word("symbolWord"), decimals: z.number().int().min(0).max(255) }),
		register: L1ToL2WitnessSchema,
		hubPreimage: instancePreimage(CONSTRUCTOR_ARGS.hub),
		aspRegistryPreimage: instancePreimage(CONSTRUCTOR_ARGS.aspRegistry),
	}),
)

const SpentNoteSchema = zodFor<SpentNote>()(
	z.object({
		owner: CompleteAddressSchema,
		label: fr,
		value: uint,
		randomness: fr,
		binder: z.object({ kind: z.literal("masterNhk"), nhkM: fq }),
		creation: z.object({ tx: TxEffectsAtAnchorHintsSchema, reg: RegistrationWitnessSchema }),
	}),
)

const CreatedNoteSchema = zodFor<CreatedNote>()(z.object({ owner: aztecAddress, label: fr, value: uint, randomness: fr }))

const ClaimInputSchema = z.object({
	salt: fr,
	recipient: aztecAddress,
	label: fr,
	changePrecommitment: fr,
	nullifier: fr,
	amount: uint,
	message: L1ToL2WitnessSchema,
})

/** A pair exit's two labelled parts in one message; every other exit has one. */
export const MAX_EXIT_PARTS = 2

const ExitEntrySchema = zodFor<ExitEntry>()(
	z.object({
		kind: z.enum(["screened", "ragequit"]),
		payee: address("payee"),
		parts: boundedArray(z.object({ label: fr, amount: uint }), MAX_EXIT_PARTS, "exit parts"),
	}),
)

const u64 = uint.refine((n) => n < 2n ** 64n, "a u64 is below 2^64")
const root = uint.refine((n) => n < Fr.MODULUS, "a root is below the field modulus")

/** A signed ASP record: its words in the ranges the registry stores them in, and a 65-byte `r ‖ s ‖ v`. */
export const AspLivenessSchema = zodFor<AspLiveness>()(
	z.object({
		record: z.object({
			sequence: u64,
			poolRoot: root,
			birthRoot: root,
			l1Block: u64,
			rootTime: u64,
			root,
			priorRoot: root,
		}),
		signedAt: u64,
		signature: hex(65, "signature"),
	}),
)

const AspMembershipSchema = z.object({
	label: fr,
	path: z.object({
		index: z.number().int().min(0),
		depth: z.number().int().min(0).max(LABEL_PATH_MAX_SIBLINGS),
		siblings: boundedArray(fr, LABEL_PATH_MAX_SIBLINGS, "label path siblings"),
	}),
})

/** Spends and claims each emit a nullifier, so together they, and the labels they prove live, fit one tx's. */
export const ValidityRequestV1Schema = zodFor<ValidityRequestV1>()(
	z.object({
		core: LinkCoreSchema,
		proof: LinkProofSchema,
		anchor: BlockHeaderSchema,
		kind: z.enum(["claims", "screened", "ragequit"]),
		spends: boundedArray(SpentNoteSchema, MAX_NULLIFIERS_PER_TX, "spends"),
		claims: boundedArray(ClaimInputSchema, MAX_NULLIFIERS_PER_TX, "claims"),
		outputs: boundedArray(CreatedNoteSchema, MAX_NOTE_HASHES_PER_TX, "outputs"),
		exits: boundedArray(ExitEntrySchema, MAX_L2_TO_L1_MSGS_PER_TX, "exits"),
		asp: z
			.object({ liveness: AspLivenessSchema, members: boundedArray(AspMembershipSchema, MAX_NULLIFIERS_PER_TX, "asp members") })
			.optional(),
	}),
)
