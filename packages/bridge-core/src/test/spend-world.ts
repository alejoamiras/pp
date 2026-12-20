/**
 * Test support for the spending requests' builders: a node over a synthetic world, the world's link, and what a
 * simulation of a transaction making given parts reports, each derived as the chain derives it.
 */
import { L1_TO_L2_MSG_TREE_HEIGHT } from "@aztec-labs/constants"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { SiblingPath } from "@aztec-labs/foundation/trees"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { computeAppNullifierHidingKey } from "@aztec-labs/stdlib/keys"
import {
	labelledNoteHash,
	noteHashNonce,
	noteNullifier,
	siloedNoteHash,
	siloedNullifier,
	uniqueNoteHash,
} from "@pp/bridge-spec/aztec/notes"
import { METADATA, REGISTER_AT, registerMessage } from "@pp/tee-policy/fixtures/claims-world"
import type { RagequitWorld } from "@pp/tee-policy/fixtures/ragequit-world"
import type { CreatedNote, SpentNote, ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import { ValidityRequestV1Schema } from "@pp/tee-policy/requests"
import { decodeTxEffectHint } from "@pp/tee-policy/tx-effect-hint"
import type { SimulatedEffects } from "../client/validity-request/effects"
import { ValidityRequestError } from "../client/validity-request/errors"
import type { ValidityLink } from "../client/validity-request/link"
import type { WitnessNode } from "../client/validity-request/witness"

/** `r` as the enclave parses it from the wire. */
export const wire = (r: unknown) => ValidityRequestV1Schema.parseAsync(JSON.parse(jsonStringify(r)))

export const errorOf = (p: Promise<unknown>) =>
	p.then(
		() => undefined,
		(e: unknown) => e,
	)

/** The builder's code, the policy's code behind a `POLICY_REFUSED`, or how anything else was thrown. */
export const codeOf = (p: Promise<unknown>) =>
	errorOf(p).then((e) => {
		if (e === undefined) return undefined
		if (!(e instanceof ValidityRequestError)) return `threw ${e}`
		return e.code === "POLICY_REFUSED" ? `POLICY_REFUSED ${e.refusal}` : e.code
	})

const attempt = <T>(f: () => Promise<T>): Promise<T | undefined> => f().catch(() => undefined)
const defined = <T>(xs: readonly (T | undefined)[]): T[] => xs.filter((x): x is T => x !== undefined)

/** A node that holds the world's L1→L2 tree at every block, each answer read after `during` runs. */
export function nodeOver(w: RagequitWorld, during: () => void = () => {}): WitnessNode {
	return {
		getL1ToL2MessageMembershipWitness: async () => {
			during()
			return [
				REGISTER_AT,
				new SiblingPath(
					L1_TO_L2_MSG_TREE_HEIGHT,
					w.l1ToL2.path(REGISTER_AT).map((f) => f.toBuffer()),
				),
			]
		},
	}
}

/** The link of `w`'s deployment, with its `register` message. */
export async function linkOf(w: RagequitWorld): Promise<ValidityLink> {
	const { register, ...proof } = w.request.proof
	const registerKey = await registerMessage(w.core, w.core.portal, METADATA)
	return { core: w.core, proof, registerKey, registerIndex: register.leafIndex }
}

/** `n`'s siloed hash as a `private_balances` note, through the chain's own derivation. */
export async function siloedOf(n: Pick<CreatedNote, "owner" | "label" | "value" | "randomness">, token: AztecAddress) {
	const fields = { owner: n.owner, label: n.label.toBigInt(), value: n.value, randomness: n.randomness.toBigInt(), storageSlot: 10n }
	return siloedNoteHash({ contract: token, noteHash: await labelledNoteHash(fields) })
}

/** The nullifier spending `s` under its binder's key, or undefined when its creating transaction does not hold it. */
export async function spendOf(s: SpentNote, token: AztecAddress): Promise<Fr | undefined> {
	const t0 = decodeTxEffectHint(s.creation.tx.txEffectsHints.txEffect)
	const first = t0.nullifiers[0]!.toBigInt()
	const siloed = await siloedOf({ ...s, owner: s.owner.address }, token)
	for (const [noteIndex, h] of t0.noteHashes.entries()) {
		const unique = await uniqueNoteHash({
			noteNonce: await noteHashNonce({ firstNullifier: first, noteIndex }),
			siloedNoteHash: siloed,
		})
		if (unique !== h.toBigInt()) continue
		const nhkApp = (await computeAppNullifierHidingKey(s.binder.nhkM, token)).toBigInt()
		return new Fr(await siloedNullifier({ contract: token, nullifier: await noteNullifier({ uniqueNoteHash: unique, nhkApp }) }))
	}
	return undefined
}

/**
 * What a transfer's transaction makes besides its parts, none of which a request carries: a sequence nullifier per
 * constrained delivery; on a first contact, the handshake registry's note and nullifier; for an undeployed account's
 * first transaction, its constructor's two nullifiers.
 */
export type SideEffects = { deliveries?: number; handshake?: boolean; deploys?: boolean }

/** The parts a simulated transaction makes; `contents` are its hub's messages to the portal, in order. */
export type SimulatedParts = {
	spends: readonly SpentNote[]
	outputs: readonly CreatedNote[]
	contents: readonly (() => bigint)[]
	sides?: SideEffects
}

/** `xs`'s entries, in an array whose own iterator yields only the first `shown` of them. */
export const yieldingFirst = <T>(xs: readonly T[], shown: number): T[] =>
	Object.assign([...xs], {
		*[Symbol.iterator]() {
			yield* xs.slice(0, shown)
		},
	})

const randoms = (n: number) => Array.from({ length: n }, () => Fr.random())

/**
 * What a simulation of a transaction making `p` reports, derived as the chain derives it: a fresh first nullifier, the
 * constructor's, each spend's nullifier, the handshake's and the deliveries'; the handshake note's hash, then each
 * output's, made unique under its index's nonce (or, with `siloed`, not yet); and the hub's message to the portal for
 * each content. A part the chain could not make leaves no effect.
 */
export async function simulationOf(core: ValidityRequestV1["core"], p: SimulatedParts, siloed = false): Promise<SimulatedEffects> {
	const token = AztecAddress.fromStringUnsafe(core.token)
	const { deliveries = 0, handshake = false, deploys = false } = p.sides ?? {}
	const first = Fr.random()
	const spent = await Promise.all(p.spends.map((s) => attempt(() => spendOf(s, token))))
	const before = handshake ? randoms(1) : []
	const written = p.outputs.map((o, i) =>
		attempt(async () => {
			const siloedNoteHash = await siloedOf(o, token)
			if (siloed) return new Fr(siloedNoteHash)
			const noteIndex = before.length + i
			return new Fr(
				await uniqueNoteHash({ noteNonce: await noteHashNonce({ firstNullifier: first.toBigInt(), noteIndex }), siloedNoteHash }),
			)
		}),
	)
	const contractAddress = AztecAddress.fromStringUnsafe(core.hub)
	const recipient = EthAddress.fromString(core.portal)
	const sent = p.contents.map((content) => attempt(async () => ({ contractAddress, message: { recipient, content: new Fr(content()) } })))
	return {
		nullifiers: [first, ...randoms(deploys ? 2 : 0), ...defined(spent), ...randoms(handshake ? 1 : 0), ...randoms(deliveries)],
		noteHashes: [...before, ...defined(await Promise.all(written))],
		l2ToL1Msgs: defined(await Promise.all(sent)),
	}
}
