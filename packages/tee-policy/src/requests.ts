/**
 * The schemas a policy request is parsed with, from the JSON `jsonStringify` (`@aztec-labs/foundation/json-rpc`)
 * writes. They check shape and size only: every array and buffer is bounded before it is parsed, and no value is
 * judged here, which is the policy's work.
 */
import {
	ARCHIVE_HEIGHT,
	L1_TO_L2_MSG_TREE_HEIGHT,
	MAX_L2_TO_L1_MSGS_PER_TX,
	MAX_NOTE_HASHES_PER_TX,
	MAX_NULLIFIERS_PER_TX,
} from "@aztec-labs/constants"
import { schemas, zodFor } from "@aztec-labs/foundation/schemas"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { CompleteAddress } from "@aztec-labs/stdlib/contract"
import { PublicKeys } from "@aztec-labs/stdlib/keys"
import { BlockHeader } from "@aztec-labs/stdlib/tx"
import type { LinkCore } from "@pp/bridge-spec/aztec"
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
	SpentNote,
	ValidityRequestV1,
} from "./policy-signer"

/** `[Field; MAX_DEPTH]` in `pp_hash::LabelPath`; a test pins it to `@pp/bridge-spec`'s `MAX_DEPTH`. */
export const LABEL_PATH_MAX_SIBLINGS = 19
/** The hub's and the ASP registry's constructors each take three fields. */
export const CONSTRUCTOR_ARGS = 3

const hex = (bytes: number, field: string) =>
	z
		.string()
		.regex(new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`), `${field} must be ${bytes} bytes of hex`)
		.transform((v) => v as `0x${string}`)

const address = (field: string) => hex(20, field)
const word = (field: string) => hex(32, field)

export const LinkCoreSchema = zodFor<LinkCore>()(
	z.object({
		chainId: schemas.BigInt,
		rollupVersion: schemas.BigInt,
		teeRegistry: address("teeRegistry"),
		teeL2Recipient: word("teeL2Recipient"),
		hub: word("hub"),
		token: word("token"),
		portal: address("portal"),
	}),
)

export const ArchiveWitnessSchema = zodFor<ArchiveWitness>()(
	z.object({
		header: BlockHeader.schema,
		siblingPath: boundedArray(schemas.Fr, ARCHIVE_HEIGHT, "archive siblingPath", { exact: true }).transform(
			(path) => path as ArchiveWitness["siblingPath"],
		),
	}),
)

export const L1ToL2WitnessSchema = membershipWitnessSchema(L1_TO_L2_MSG_TREE_HEIGHT, "l1ToL2Witness")

export const RegistrationWitnessSchema = zodFor<RegistrationWitness>()(
	z.object({ archive: ArchiveWitnessSchema, leaf: L1ToL2WitnessSchema }),
)

export const SettleRequestV2Schema = zodFor<SettleRequestV2>()(
	z.object({
		core: LinkCoreSchema,
		checkpointNumber: schemas.BigInt,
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

const InstancePreimageSchema = zodFor<InstancePreimage>()(
	z.object({
		salt: schemas.Fr,
		deployer: AztecAddress.schema,
		contractClassId: schemas.Fr,
		publicKeys: PublicKeys.schema,
		constructorArgs: boundedArray(schemas.Fr, CONSTRUCTOR_ARGS, "constructorArgs", { exact: true }),
	}),
)

const LinkProofSchema = zodFor<LinkProof>()(
	z.object({
		erc20: address("erc20"),
		metadata: z.object({ nameWord: word("nameWord"), symbolWord: word("symbolWord"), decimals: z.number().int().min(0).max(255) }),
		register: L1ToL2WitnessSchema,
		hubPreimage: InstancePreimageSchema,
		aspRegistryPreimage: InstancePreimageSchema,
	}),
)

const SpentNoteSchema = zodFor<SpentNote>()(
	z.object({
		owner: CompleteAddress.schema,
		label: schemas.Fr,
		value: schemas.BigInt,
		randomness: schemas.Fr,
		binder: z.object({ kind: z.literal("masterNhk"), nhkM: schemas.Fq }),
		creation: z.object({ tx: TxEffectsAtAnchorHintsSchema, reg: RegistrationWitnessSchema }),
	}),
)

const CreatedNoteSchema = zodFor<CreatedNote>()(
	z.object({ owner: AztecAddress.schema, label: schemas.Fr, value: schemas.BigInt, randomness: schemas.Fr }),
)

const ClaimInputSchema = z.object({
	salt: schemas.Fr,
	recipient: AztecAddress.schema,
	label: schemas.Fr,
	changePrecommitment: schemas.Fr,
	nullifier: schemas.Fr,
	amount: schemas.BigInt,
	message: L1ToL2WitnessSchema,
})

const ExitEntrySchema = zodFor<ExitEntry>()(
	z.object({
		kind: z.enum(["screened", "ragequit"]),
		payee: address("payee"),
		parts: boundedArray(z.object({ label: schemas.Fr, amount: schemas.BigInt }), 2, "exit parts"),
	}),
)

const AspMembershipSchema = z.object({
	label: schemas.Fr,
	path: z.object({
		index: z.number().int().min(0),
		depth: z.number().int().min(0).max(LABEL_PATH_MAX_SIBLINGS),
		siblings: boundedArray(schemas.Fr, LABEL_PATH_MAX_SIBLINGS, "label path siblings"),
	}),
})

/** Spends and claims each emit a nullifier, so together they, and the labels they prove live, fit one tx's. */
export const ValidityRequestV1Schema = zodFor<ValidityRequestV1>()(
	z.object({
		core: LinkCoreSchema,
		proof: LinkProofSchema,
		anchor: BlockHeader.schema,
		kind: z.enum(["claims", "screened", "ragequit"]),
		spends: boundedArray(SpentNoteSchema, MAX_NULLIFIERS_PER_TX, "spends"),
		claims: boundedArray(ClaimInputSchema, MAX_NULLIFIERS_PER_TX, "claims"),
		outputs: boundedArray(CreatedNoteSchema, MAX_NOTE_HASHES_PER_TX, "outputs"),
		exits: boundedArray(ExitEntrySchema, MAX_L2_TO_L1_MSGS_PER_TX, "exits"),
		asp: z
			.object({ liveness: z.unknown(), members: boundedArray(AspMembershipSchema, MAX_NULLIFIERS_PER_TX, "asp members") })
			.optional(),
	}),
)
