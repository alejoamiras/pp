// A stand-in validity policy and the requests it reads, for tests of the method around the policy: the transport, the
// sealing, the signer, its memo and its cap. The image deletes `src/testing/`, so no measured image runs it.
import { L1_TO_L2_MSG_TREE_HEIGHT, MAX_L2_TO_L1_MSGS_PER_TX, MAX_NOTE_HASHES_PER_TX, MAX_NULLIFIERS_PER_TX } from "@aztec-labs/constants"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { MembershipWitness } from "@aztec-labs/foundation/trees"
import { GrumpkinScalar } from "@aztec-labs/foundation/curves/grumpkin"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { CompleteAddress } from "@aztec-labs/stdlib/contract"
import { PublicKeys } from "@aztec-labs/stdlib/keys"
import { BlockHeader } from "@aztec-labs/stdlib/tx"
import type { ValidityBodyV1 } from "@pp/bridge-spec/aztec/validity"
import { SYNTHETIC_CORE, largestSettleRequest, settleWorld } from "@pp/tee-policy/fixtures/synthetic"
import type { InstancePreimage, ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import { VALIDITY_REFUSALS, ValidityRefusedError } from "@pp/tee-policy/refusals"
import { LABEL_PATH_MAX_SIBLINGS, MAX_EXIT_PARTS } from "@pp/tee-policy/requests"
import { checkSettle } from "@pp/tee-policy/settle"

import type { EnclavePolicy } from "../policy-signer"

type Hex = `0x${string}`

const word = (n: bigint): Hex => `0x${n.toString(16).padStart(64, "0")}`

/** A claim of this amount is refused with the first validity refusal; one of `FAULT_AMOUNT` makes the check throw. */
export const REFUSED_AMOUNT = 0n
export const FAULT_AMOUNT = 1n

/**
 * The stand-in check: a claim's nullifier is a required nullifier, an output's randomness a siloed note hash and an
 * exit's first label an exit message hash, so a test picks the body by picking the request.
 */
export const STUB_POLICY: EnclavePolicy = {
	checkSettle,
	checkValidity: async (req: ValidityRequestV1): Promise<ValidityBodyV1> => {
		if (req.claims.some((c) => c.amount === REFUSED_AMOUNT)) throw new ValidityRefusedError(VALIDITY_REFUSALS[0])
		if (req.claims.some((c) => c.amount === FAULT_AMOUNT)) throw new Error("the stand-in check failed")
		return {
			linkHash: word(0x11n),
			anchorBlockHash: word(0x22n),
			requiredNullifiers: req.claims.map((c) => c.nullifier.toString() as Hex),
			siloedNoteHashes: req.outputs.map((o) => o.randomness.toString() as Hex),
			exitMessageHashes: req.exits.map((e) => e.parts[0]!.label.toString() as Hex),
		}
	},
}

const witness = () => new MembershipWitness(L1_TO_L2_MSG_TREE_HEIGHT, 0n, Array(L1_TO_L2_MSG_TREE_HEIGHT).fill(Fr.ZERO) as never)

async function preimage(): Promise<InstancePreimage> {
	return {
		salt: Fr.random(),
		deployer: await AztecAddress.random(),
		contractClassId: Fr.random(),
		publicKeys: await PublicKeys.random(),
		constructorArgs: [Fr.random(), Fr.random(), Fr.random()],
	}
}

/** What a stand-in request holds: its claims' nullifiers and amounts, its outputs' randomness, how many exits. */
export type StubShape = { nullifiers: bigint[]; amount?: bigint; outputs?: bigint[]; exits?: number; salt?: bigint }

/** A request the schema takes and `STUB_POLICY` reads as `shape` says; `salt` lands in every claim and nowhere in the body. */
export async function stubValidityRequest(shape: StubShape): Promise<ValidityRequestV1> {
	const recipient = await AztecAddress.random()
	return {
		core: SYNTHETIC_CORE,
		proof: {
			erc20: "0xe200000000000000000000000000000000000e20",
			metadata: { nameWord: word(0x5359n), symbolWord: word(0x53n), decimals: 6 },
			register: witness(),
			hubPreimage: await preimage(),
			aspRegistryPreimage: await preimage(),
		},
		anchor: BlockHeader.empty(),
		kind: "claims",
		spends: [],
		claims: shape.nullifiers.map((n) => ({
			salt: new Fr(shape.salt ?? 7n),
			recipient,
			label: new Fr(1000n),
			changePrecommitment: new Fr(3n),
			nullifier: new Fr(n),
			amount: shape.amount ?? 25n,
			message: witness(),
		})),
		outputs: (shape.outputs ?? []).map((r) => ({ owner: recipient, label: new Fr(1000n), value: 5n, randomness: new Fr(r) })),
		exits: Array.from({ length: shape.exits ?? 0 }, (_, i) => ({
			kind: "ragequit" as const,
			payee: "0x00000000000000000000000000000000000000Ee",
			parts: [{ label: new Fr(BigInt(2000 + i)), amount: 1n }],
		})),
	}
}

/** The request whose answer is the largest a validity body can be: every list at its per-transaction bound. */
export function largestAnswerRequest(): Promise<ValidityRequestV1> {
	const n = (k: number, from: bigint) => Array.from({ length: k }, (_, i) => Fr.MODULUS - 1n - from - BigInt(i))
	return stubValidityRequest({
		nullifiers: n(MAX_NULLIFIERS_PER_TX, 0n),
		outputs: n(MAX_NOTE_HASHES_PER_TX, 1000n),
		exits: MAX_L2_TO_L1_MSGS_PER_TX,
	})
}

/**
 * The largest request the schema takes: every list at its bound, each spend with the widest creation hints, every
 * integer at its widest. The schema bounds spends and claims apart, so this is larger than any request the policy passes.
 */
export async function largestValidityRequest(): Promise<ValidityRequestV1> {
	const widest = new Fr(Fr.MODULUS - 1n)
	const [uint, u64, root] = [10n ** 78n - 1n, 2n ** 64n - 1n, Fr.MODULUS - 1n]
	const settle = largestSettleRequest((await settleWorld(SYNTHETIC_CORE)).request)
	const base = await largestAnswerRequest()
	const spend = {
		owner: await CompleteAddress.random(),
		label: widest,
		value: uint,
		randomness: widest,
		binder: { kind: "masterNhk" as const, nhkM: GrumpkinScalar.random() },
		creation: {
			tx: {
				anchorRelation: {
					kind: "txBlockIsAncestorOfAnchor" as const,
					archiveMembershipWitness: settle.tx.archiveMembershipWitness,
				},
				txEffectsHints: settle.tx.txEffectsHints,
			},
			reg: settle.reg,
		},
	}
	const member = {
		label: widest,
		path: { index: Number.MAX_SAFE_INTEGER, depth: LABEL_PATH_MAX_SIBLINGS, siblings: Array(LABEL_PATH_MAX_SIBLINGS).fill(widest) },
	}
	return {
		...base,
		proof: { ...base.proof, metadata: { ...base.proof.metadata, decimals: 255 } },
		spends: Array.from({ length: MAX_NULLIFIERS_PER_TX }, () => spend),
		claims: base.claims.map((c) => ({ ...c, amount: uint })),
		outputs: base.outputs.map((o) => ({ ...o, value: uint })),
		exits: base.exits.map((e) => ({ ...e, parts: Array(MAX_EXIT_PARTS).fill({ ...e.parts[0]!, amount: uint }) })),
		asp: {
			liveness: {
				record: { sequence: u64, poolRoot: root, birthRoot: root, l1Block: u64, rootTime: u64, root, priorRoot: root },
				signedAt: u64,
				signature: `0x${"ff".repeat(65)}`,
			},
			members: Array.from({ length: MAX_NULLIFIERS_PER_TX }, () => member),
		},
	}
}
