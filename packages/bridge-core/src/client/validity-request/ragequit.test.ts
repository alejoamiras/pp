import { L1_TO_L2_MSG_TREE_HEIGHT } from "@aztec-labs/constants"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { GrumpkinScalar } from "@aztec-labs/foundation/curves/grumpkin"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { SiblingPath } from "@aztec-labs/foundation/trees"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { noteHashNonce, uniqueNoteHash } from "@pp/bridge-spec/aztec/notes"
import { METADATA, REGISTER_AT, registerMessage } from "@pp/tee-policy/fixtures/claims-world"
import { type RagequitChange, type RagequitWorld, ragequitWorld } from "@pp/tee-policy/fixtures/ragequit-world"
import { siloedLabelledNote } from "@pp/tee-policy/notes"
import { ValidityRequestV1Schema } from "@pp/tee-policy/requests"
import type { SpentNote } from "@pp/tee-policy/policy-signer"
import { checkValidity } from "@pp/tee-policy/validity"
import { describe, expect, it } from "vitest"
import { labelledTokenArtifact, tokenBridgeHubArtifact } from "../../artifacts"
import { type RagequitRequestInput, ragequitValidityRequest, type SimulatedEffects, ValidityRequestError, type WitnessNode } from "."

const CLASSES = { hub: tokenBridgeHubArtifact, token: labelledTokenArtifact }

/** `r` as the enclave parses it from the wire. */
const wire = (r: unknown) => ValidityRequestV1Schema.parseAsync(JSON.parse(jsonStringify(r)))

const codeOf = (p: Promise<unknown>) =>
	p.then(
		() => undefined,
		(e) => (e instanceof ValidityRequestError ? e.code : `threw ${e}`),
	)

/** A node that holds the world's L1→L2 tree at every block, each answer read after `during` runs. */
function nodeOver(w: RagequitWorld, during: () => void = () => {}): WitnessNode {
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

/**
 * What a simulation of the world's transaction reports: a fresh first nullifier, the spend's, and each output's hash,
 * made unique under its index's nonce or, with `siloed`, not yet.
 */
async function simulatedOf(w: RagequitWorld, siloed = false): Promise<SimulatedEffects> {
	const token = AztecAddress.fromStringUnsafe(w.core.token)
	const first = Fr.random()
	const noteHashes = await Promise.all(
		w.request.outputs.map(async (o, noteIndex) => {
			const n = { owner: o.owner, label: o.label.toBigInt(), value: o.value, randomness: o.randomness.toBigInt() }
			const siloedNoteHash = await siloedLabelledNote(n, token)
			if (siloed) return new Fr(siloedNoteHash)
			const noteNonce = await noteHashNonce({ firstNullifier: first.toBigInt(), noteIndex })
			return new Fr(await uniqueNoteHash({ noteNonce, siloedNoteHash }))
		}),
	)
	return { nullifiers: [first, Fr.fromHexString(w.expected.requiredNullifiers[0]!)], noteHashes }
}

async function build(w: RagequitWorld, edit: Partial<RagequitRequestInput> & { spends?: SpentNote[]; node?: WitnessNode } = {}) {
	const { register, ...proof } = w.request.proof
	const link = {
		core: w.core,
		proof,
		registerKey: await registerMessage(w.core, w.core.portal, METADATA),
		registerIndex: register.leafIndex,
	}
	const { spends = w.request.spends, node = nodeOver(w), ...o } = edit
	const input = { outputs: w.request.outputs, exits: w.request.exits, anchor: w.anchor, simulated: await simulatedOf(w), ...o }
	return ragequitValidityRequest(node, link, spends, input)
}

describe("ragequitValidityRequest", () => {
	it("builds the request the policy signs: the world's spend, its change and its exits, with or without change", async () => {
		for (const change of [{}, { amounts: [40n] }] as RagequitChange[]) {
			const w = await ragequitWorld(CLASSES, change)
			const built = await build(w)
			expect(await wire(built)).toEqual(await wire(w.request))
			expect(await checkValidity(built)).toEqual(w.expected)
			expect(await wire(await build(w, { simulated: await simulatedOf(w, true) }))).toEqual(await wire(w.request))
		}
	})

	it("refuses a change output the transaction spends itself, and a spend it does not make or makes twice", async () => {
		const w = await ragequitWorld(CLASSES)
		const squashed = { ...(await simulatedOf(w)), noteHashes: [] }
		expect(await codeOf(build(w, { simulated: squashed }))).toBe("PENDING_SPEND")
		const unspent = { ...(await simulatedOf(w)), nullifiers: [Fr.random(), Fr.random()] }
		expect(await codeOf(build(w, { simulated: unspent }))).toBe("INPUT_INVALID")
		const spend = w.request.spends[0]!
		const other = { ...spend, binder: { kind: "masterNhk" as const, nhkM: GrumpkinScalar.random() } }
		for (const spends of [[], [spend, spend], [other]]) expect(await codeOf(build(w, { spends }))).toBe("INPUT_INVALID")
	})

	it("refuses an exit that is not one ragequit part, and a creation proven at another anchor", async () => {
		const w = await ragequitWorld(CLASSES)
		const [exit] = w.request.exits as [RagequitWorld["request"]["exits"][number]]
		const exits = [[], [{ ...exit, kind: "screened" as const }], [{ ...exit, parts: [...exit.parts, ...exit.parts] }]]
		for (const e of exits) expect(await codeOf(build(w, { exits: e }))).toBe("INPUT_INVALID")
		expect(await codeOf(build(w, { anchor: w.block4 }))).toBe("NOT_IN_ANCHOR")
		// A header the anchor's archive does not hold, at a path that folds another block's leaf.
		const spend = w.request.spends[0]!
		const { creation } = spend
		const elsewhere = { header: w.block3, siblingPath: creation.s1Anchor.siblingPath }
		const moved = [
			{ ...creation, s1Anchor: elsewhere },
			{ ...creation, reg: { ...creation.reg, archive: elsewhere } },
		]
		for (const c of moved) expect(await codeOf(build(w, { spends: [{ ...spend, creation: c }] }))).toBe("NOT_IN_ANCHOR")
	})

	it("builds from what it was given, whatever the caller changes while a read is pending", async () => {
		const w = await ragequitWorld(CLASSES)
		const spends = [{ ...w.request.spends[0]! }]
		const outputs = [{ ...w.request.outputs[0]! }]
		const node = nodeOver(w, () => {
			spends[0]!.value = 1n
			outputs[0]!.value = 1n
		})
		const built = await build(w, { spends, outputs, node })
		expect([built.spends[0]!.value, built.outputs[0]!.value]).toEqual([w.request.spends[0]!.value, w.request.outputs[0]!.value])
	})
})
