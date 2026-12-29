/**
 * What a client asks the enclave policy to sign, and what it answers: plain data, parsed into verified forms by the
 * policy before any rule reads it. The hashed parts (`LinkCore`, `ValidityBodyV1`) are defined in `@pp/bridge-spec/aztec`.
 */
import type { L1_TO_L2_MSG_TREE_HEIGHT, ARCHIVE_HEIGHT } from "@aztec-labs/constants"
import type { Fr } from "@aztec-labs/foundation/curves/bn254"
import type { GrumpkinScalar } from "@aztec-labs/foundation/curves/grumpkin"
import type { MembershipWitness } from "@aztec-labs/foundation/trees"
import type { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import type { CompleteAddress } from "@aztec-labs/stdlib/contract"
import type { PublicKeys } from "@aztec-labs/stdlib/keys"
import type { BlockHeader } from "@aztec-labs/stdlib/tx"
import type { HubTokenWords, LinkCore, ValidityBodyV1 } from "@pp/bridge-spec/aztec"
import type { SignedAspRecordV1 } from "@pp/bridge-spec/aztec/asp-record"
import type { ArchivedTxEffectsHints, TxEffectsAtAnchorHints } from "./hints"

type Hex = `0x${string}`
/** An L1 address. */
type Address = `0x${string}`

/**
 * A block header proven into an archive. Its leaf index is the header's block number, so the path carries no index
 * of its own to disagree with the header.
 */
export type ArchiveWitness = { header: BlockHeader; siblingPath: MembershipWitness<typeof ARCHIVE_HEIGHT>["siblingPath"] }

/**
 * An L1→L2 message's leaf in the message tree of the header it is proven against. The policy rebuilds the leaf, and
 * the witness's `leafIndex` is the only index of that message.
 */
export type L1ToL2Witness = MembershipWitness<typeof L1_TO_L2_MSG_TREE_HEIGHT>

/**
 * An enclave key's `register_signer` message, in some block of the archive the signature binds. The message tree's
 * root is read from `archive.header`, the one header proven into that archive.
 */
export type RegistrationWitness = { archive: ArchiveWitness; leaf: L1ToL2Witness }

/** What a contract address is derived from; the policy applies the fixed constructor selector itself. */
export type InstancePreimage = {
	salt: Fr
	deployer: AztecAddress
	contractClassId: Fr
	publicKeys: PublicKeys
	constructorArgs: Fr[]
}

/** What authenticates `LinkCore`'s Aztec side: the factory's `register` message and the hub's and registry's preimages. */
export type LinkProof = {
	erc20: Address
	/** The factory's words for the token, as its `register` message commits to them. */
	metadata: HubTokenWords
	register: L1ToL2Witness
	hubPreimage: InstancePreimage
	aspRegistryPreimage: InstancePreimage
}

/** A label's path in the ASP tree; depth 0 is refused, as the token refuses it. */
export type LabelPath = { index: number; depth: number; siblings: Fr[] }
export type AspMembership = { label: Fr; path: LabelPath }

/**
 * The ASP record a screened request is checked against (D7 (b), timed): the registry's record as its ASP key signed it
 * at Aztec time `signedAt`. The key and the window it is taken in come from the registry's preimage, never from here.
 */
export type AspLiveness = SignedAspRecordV1

/** Spend authority over the owner's notes: today the master nullifier-hiding key, which proves `npkMHash`. */
export type BinderWitness = { kind: "masterNhk"; nhkM: GrumpkinScalar }

export type SpentNote = {
	owner: CompleteAddress
	label: Fr
	value: bigint
	randomness: Fr
	binder: BinderWitness
	/** The transaction that created the note, its relation to the anchor, and its S1's signer registration and anchor. */
	creation: {
		tx: TxEffectsAtAnchorHints
		reg: RegistrationWitness
		/** Proves the header the creating transaction's S1 is anchored at is a block in the spend anchor's archive. */
		s1Anchor: ArchiveWitness
	}
}

export type CreatedNote = { owner: AztecAddress; label: Fr; value: bigint; randomness: Fr }

/** A claim of an L1 deposit, its message proven at the request's anchor. */
export type ClaimInput = {
	salt: Fr
	recipient: AztecAddress
	label: Fr
	changePrecommitment: Fr
	nullifier: Fr
	amount: bigint
	message: L1ToL2Witness
}

/** One exit message: one or two labelled parts whose amounts sum to the message's. */
export type ExitEntry = { kind: "screened" | "ragequit"; payee: Address; parts: { label: Fr; amount: bigint }[] }

export type ValidityRequestV1 = {
	core: LinkCore
	proof: LinkProof
	anchor: BlockHeader
	kind: "claims" | "screened" | "ragequit"
	spends: SpentNote[]
	claims: ClaimInput[]
	outputs: CreatedNote[]
	exits: ExitEntry[]
	/** Screened requests only: the signed record, and each label it proves live, against one of the record's roots. */
	asp?: { liveness: AspLiveness; members: AspMembership[] }
}

export type SettleRequestV2 = {
	core: LinkCore
	checkpointNumber: bigint
	archiveRoot: Hex
	tx: ArchivedTxEffectsHints
	indexInTx: number
	anchor: ArchiveWitness
	reg: RegistrationWitness
}

/** A settle co-signature, answered at the request's own checkpoint number; a repeat of its digest gets the same signature. */
export type SettleV2 = { signature: Hex; exitId: Hex; checkpointNumber: bigint }

/**
 * A signed S1 as the enclave returns it: the body, the enclave key's L1 address, and the 65-byte `r ‖ s ‖ v` signature
 * over `validityDigestV1(body)` with low `s` and `v` 27 or 28. The client publishes it with `publishedValidityV1`, which
 * puts the recovered 64-byte key in place of the address and adds `registrationLeafIndex`.
 */
export type SignedValidityV1 = ValidityBodyV1 & { signer: Address; signature: Hex }

export interface PolicySigner {
	signValidity(req: ValidityRequestV1): Promise<SignedValidityV1>
	cosignSettle(req: SettleRequestV2): Promise<SettleV2>
}
