import { L1_TO_L2_MSG_TREE_HEIGHT } from "@aztec-labs/constants"
import { flipSignature } from "@aztec-labs/foundation/crypto/secp256k1-signer"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { GrumpkinScalar } from "@aztec-labs/foundation/curves/grumpkin"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { Signature } from "@aztec-labs/foundation/eth-signature"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { SiblingPath } from "@aztec-labs/foundation/trees"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { computeAppNullifierHidingKey, deriveMasterNullifierHidingSecretKey } from "@aztec-labs/stdlib/keys"
import { ragequitContentV1 } from "@pp/bridge-spec"
import {
	labelledNoteHash,
	noteHashNonce,
	noteNullifier,
	siloedNoteHash,
	siloedNullifier,
	uniqueNoteHash,
} from "@pp/bridge-spec/aztec/notes"
import { SPEND_WINDOW } from "@pp/bridge-spec/aztec/validity"
import { fixtureSecretKey } from "@pp/tee-policy/fixtures"
import { METADATA, REGISTER_AT, registerMessage } from "@pp/tee-policy/fixtures/claims-world"
import { type RagequitChange, type RagequitWorld, ragequitWorld } from "@pp/tee-policy/fixtures/ragequit-world"
import { headerAt, SYNTHETIC_CORE, seededSigner } from "@pp/tee-policy/fixtures/synthetic"
import type { CreatedNote, ExitEntry, SpentNote, ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import { ValidityRefusedError } from "@pp/tee-policy/refusals"
import { ValidityRequestV1Schema } from "@pp/tee-policy/requests"
import { decodeTxEffectHint } from "@pp/tee-policy/tx-effect-hint"
import { checkValidity } from "@pp/tee-policy/validity"
import { describe, expect, it } from "vitest"
import { labelledTokenArtifact, tokenBridgeHubArtifact } from "../../artifacts"
import {
	type RagequitRequestInput,
	ragequitValidityRequest,
	type SimulatedEffects,
	type ValidityLink,
	ValidityRequestError,
	type WitnessNode,
} from "."

const CLASSES = { hub: tokenBridgeHubArtifact, token: labelledTokenArtifact }
const LATER = 3n * 365n * 86_400n
const UNREGISTERED = "pp.fixture.unregistered.v1"

/** `r` as the enclave parses it from the wire. */
const wire = (r: unknown) => ValidityRequestV1Schema.parseAsync(JSON.parse(jsonStringify(r)))

const errorOf = (p: Promise<unknown>) =>
	p.then(
		() => undefined,
		(e: unknown) => e,
	)

/** The builder's code, the policy's code behind a `POLICY_REFUSED`, or how anything else was thrown. */
const codeOf = (p: Promise<unknown>) =>
	errorOf(p).then((e) => {
		if (e === undefined) return undefined
		if (!(e instanceof ValidityRequestError)) return `threw ${e}`
		return e.code === "POLICY_REFUSED" ? `POLICY_REFUSED ${e.refusal}` : e.code
	})

const attempt = <T>(f: () => Promise<T>): Promise<T | undefined> => f().catch(() => undefined)
const defined = <T>(xs: readonly (T | undefined)[]): T[] => xs.filter((x): x is T => x !== undefined)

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

/** `n`'s siloed hash as a `private_balances` note, through the chain's own derivation. */
async function siloedOf(n: Pick<CreatedNote, "owner" | "label" | "value" | "randomness">, token: AztecAddress) {
	const fields = { owner: n.owner, label: n.label.toBigInt(), value: n.value, randomness: n.randomness.toBigInt(), storageSlot: 10n }
	return siloedNoteHash({ contract: token, noteHash: await labelledNoteHash(fields) })
}

/** The nullifier spending `s` under its binder's key, or undefined when its creating transaction does not hold it. */
async function spendOf(s: SpentNote, token: AztecAddress): Promise<Fr | undefined> {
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

type Parts = { spends: readonly SpentNote[]; outputs: readonly CreatedNote[]; exits: readonly ExitEntry[] }

/**
 * What a simulation of a transaction making `p` reports, derived as the chain derives it: a fresh first nullifier, each
 * spend's nullifier, each output's hash made unique under its index's nonce (or, with `siloed`, not yet), and the hub's
 * message to the portal for each exit part. A part the chain could not make leaves no effect.
 */
async function simulationOf(core: ValidityRequestV1["core"], p: Parts, siloed = false): Promise<SimulatedEffects> {
	const token = AztecAddress.fromStringUnsafe(core.token)
	const first = Fr.random()
	const spent = await Promise.all(p.spends.map((s) => attempt(() => spendOf(s, token))))
	const written = p.outputs.map((o, noteIndex) =>
		attempt(async () => {
			const siloedNoteHash = await siloedOf(o, token)
			if (siloed) return new Fr(siloedNoteHash)
			return new Fr(
				await uniqueNoteHash({ noteNonce: await noteHashNonce({ firstNullifier: first.toBigInt(), noteIndex }), siloedNoteHash }),
			)
		}),
	)
	const contractAddress = AztecAddress.fromStringUnsafe(core.hub)
	const recipient = EthAddress.fromString(core.portal)
	const sent = p.exits.flatMap((e) =>
		e.parts.map((part) =>
			attempt(async () => {
				const content = new Fr(ragequitContentV1({ payee: e.payee, amount: part.amount, label: part.label.toBigInt() }))
				return { contractAddress, message: { recipient, content } }
			}),
		),
	)
	return {
		nullifiers: [first, ...defined(spent)],
		noteHashes: defined(await Promise.all(written)),
		l2ToL1Msgs: defined(await Promise.all(sent)),
	}
}

type Edit = Partial<RagequitRequestInput & Parts> & { node?: WitnessNode; link?: ValidityLink }

/** The link of `w`'s deployment, with its `register` message. */
async function linkOf(w: RagequitWorld) {
	const { register, ...proof } = w.request.proof
	const registerKey = await registerMessage(w.core, w.core.portal, METADATA)
	return { core: w.core, proof, registerKey, registerIndex: register.leafIndex }
}

/** The builder over `w`'s link and node, for `w`'s request with `edit`'s parts and, unless given, a simulation of them. */
async function build(w: RagequitWorld, edit: Edit = {}) {
	const link = edit.link ?? (await linkOf(w))
	const { spends = w.request.spends, outputs = w.request.outputs, exits = w.request.exits, anchor = w.anchor } = edit
	const simulated = edit.simulated ?? (await simulationOf(w.core, { spends, outputs, exits }))
	return ragequitValidityRequest(edit.node ?? nodeOver(w), link, spends, { outputs, exits, anchor, simulated })
}

const malleated = (h: `0x${string}`) => flipSignature(Signature.fromString(h)).toString() as `0x${string}`

describe("ragequitValidityRequest", () => {
	it("builds the request the policy signs: the world's spend, its change and its exits, with or without change", async () => {
		for (const change of [{}, { amounts: [40n] }] as RagequitChange[]) {
			const w = await ragequitWorld(CLASSES, change)
			const built = await build(w)
			expect(await wire(built)).toEqual(await wire(w.request))
			expect(await checkValidity(built)).toEqual(w.expected)
			const siloed = await simulationOf(w.core, w.request, true)
			expect(await wire(await build(w, { simulated: siloed }))).toEqual(await wire(w.request))
		}
	})

	it("refuses spends and outputs the simulation does not make: each spend's nullifier past the first, each output's hash once", async () => {
		const w = await ragequitWorld(CLASSES)
		const sim = await simulationOf(w.core, w.request)
		const [first, spent] = sim.nullifiers as [Fr, Fr]
		const [spend] = w.request.spends as [SpentNote]
		const [out] = w.request.outputs as [CreatedNote]
		const other = { ...spend, binder: { kind: "masterNhk" as const, nhkM: GrumpkinScalar.random() } }
		const cases: [string, Edit, string][] = [
			["no note hash for the change", { simulated: { ...sim, noteHashes: [] } }, "PENDING_SPEND"],
			["the change twice, against its one hash", { outputs: [out, out], simulated: sim }, "PENDING_SPEND"],
			[
				"a note hash no output accounts for",
				{ simulated: { ...sim, noteHashes: [...sim.noteHashes, Fr.random()] } },
				"INPUT_INVALID",
			],
			["no nullifier for the spend", { simulated: { ...sim, nullifiers: [first, Fr.random()] } }, "INPUT_INVALID"],
			["the spend's nullifier only as the transaction's own", { simulated: { ...sim, nullifiers: [spent, first] } }, "INPUT_INVALID"],
			["a spend under a key the simulation did not use", { spends: [other], simulated: sim }, "INPUT_INVALID"],
			["the same spend twice", { spends: [spend, spend] }, "INPUT_INVALID"],
			["a nullifier no spend accounts for", { simulated: { ...sim, nullifiers: [...sim.nullifiers, Fr.random()] } }, "INPUT_INVALID"],
			["the spend's nullifier made twice", { simulated: { ...sim, nullifiers: [first, spent, spent] } }, "INPUT_INVALID"],
		]
		const got = await Promise.all(cases.map(([, edit]) => codeOf(build(w, edit))))
		expect(Object.fromEntries(cases.map(([name], i) => [name, got[i]]))).toEqual(Object.fromEntries(cases.map(([n, , c]) => [n, c])))
	})

	it("refuses outputs the simulation writes in another order", async () => {
		const w = await ragequitWorld(CLASSES)
		const [out] = w.request.outputs as [CreatedNote]
		const split = [
			{ ...out, value: 10n },
			{ ...out, value: 5n, randomness: new Fr(0x5917n) },
		]
		const sim = await simulationOf(w.core, { ...w.request, outputs: split })
		expect((await build(w, { outputs: split, simulated: sim })).outputs).toHaveLength(2)
		expect(await codeOf(build(w, { outputs: [...split].reverse(), simulated: sim }))).toBe("INPUT_INVALID")
	})

	it("refuses exits the simulation does not send: the hub's ragequit message to the portal for each, in order", async () => {
		const w = await ragequitWorld(CLASSES, { amounts: [10n, 15n] })
		const sim = await simulationOf(w.core, w.request)
		const [a, b] = w.request.exits as [ExitEntry, ExitEntry]
		const [m] = sim.l2ToL1Msgs
		const msgs = (l2ToL1Msgs: SimulatedEffects["l2ToL1Msgs"]) => ({ simulated: { ...sim, l2ToL1Msgs } })
		const portal = EthAddress.fromString(w.core.portal)
		const cases: [string, Edit][] = [
			["exits in another order", { exits: [b, a], simulated: sim }],
			["another payee", { exits: [{ ...a, payee: `0x${"bb".repeat(20)}` }, b], simulated: sim }],
			["another amount", { exits: [{ ...a, parts: [{ ...a.parts[0]!, amount: 11n }] }, b], simulated: sim }],
			["one message more", msgs([...sim.l2ToL1Msgs, m!])],
			[
				"a message from another contract",
				msgs([{ ...m!, contractAddress: AztecAddress.fromStringUnsafe(w.core.token) }, sim.l2ToL1Msgs[1]!]),
			],
			[
				"a message to another recipient",
				msgs([{ ...m!, message: { ...m!.message, recipient: EthAddress.random() } }, sim.l2ToL1Msgs[1]!]),
			],
			["a message of other content", msgs([{ ...m!, message: { recipient: portal, content: Fr.random() } }, sim.l2ToL1Msgs[1]!])],
			["one message fewer", msgs([m!])],
		]
		const got = await Promise.all(cases.map(([, edit]) => codeOf(build(w, edit))))
		expect(Object.fromEntries(cases.map(([name], i) => [name, got[i]]))).toEqual(
			Object.fromEntries(cases.map(([n]) => [n, "INPUT_INVALID"])),
		)
	})

	it("returns no request the policy refuses: a header moved to another archived block, with its own path, is the policy's code", async () => {
		const w = await ragequitWorld(CLASSES)
		const [spend] = w.request.spends as [SpentNote]
		const { creation } = spend
		const block3 = { header: w.block3, siblingPath: w.archive.path(3n) as never }
		const moved = (c: SpentNote["creation"]) => build(w, { spends: [{ ...spend, creation: c }] })
		expect(await codeOf(moved({ ...creation, s1Anchor: block3 }))).toBe("POLICY_REFUSED S1_INPUT_ANCHOR")
		expect(await codeOf(moved({ ...creation, reg: { ...creation.reg, archive: block3 } }))).toBe("POLICY_REFUSED S1_INPUT_SIGNER")
	})

	it("refuses a part out of its range as INPUT_INVALID naming no value, before it reads the node", async () => {
		const w = await ragequitWorld(CLASSES)
		const sim = await simulationOf(w.core, w.request)
		const [spend] = w.request.spends as [SpentNote]
		const [out] = w.request.outputs as [CreatedNote]
		const beyond = `0x${"f".repeat(64)}`
		const nhkM = { toJSON: () => beyond } as unknown as GrumpkinScalar
		const link = await linkOf(w)
		let reads = 0
		const node = {
			getL1ToL2MessageMembershipWitness: async () => {
				reads++
				return undefined
			},
		}
		const cases: Edit[] = [
			{ spends: [{ ...spend, binder: { kind: "masterNhk", nhkM } }] },
			{ outputs: [{ ...out, value: 2n ** 128n }] },
			{ outputs: [{ ...out, value: -1n }] },
			{ spends: [{ ...spend, value: 2n ** 128n }] },
			{ simulated: { ...sim, noteHashes: [...sim.noteHashes, ...Array.from({ length: 64 }, () => Fr.random())] } },
			{
				spends: [
					{
						...spend,
						binder: {
							kind: "masterNhk",
							get nhkM(): GrumpkinScalar {
								throw new Error(beyond)
							},
						},
					},
				],
			},
			// The policy refuses these too, after the node read; with a simulation that makes them, only the builder can stop it.
			{ spends: [], simulated: undefined },
			{ exits: [], simulated: undefined },
			{ exits: [{ ...w.request.exits[0]!, kind: "screened" }], simulated: undefined },
			{
				exits: [{ ...w.request.exits[0]!, parts: [...w.request.exits[0]!.parts, ...w.request.exits[0]!.parts] }],
				simulated: undefined,
			},
			// A caller's object that throws this module's own error is still a fresh refusal, naming nothing it carried.
			{
				spends: [
					{
						...spend,
						get value(): bigint {
							throw Object.assign(new ValidityRequestError("PENDING_SPEND"), { message: beyond })
						},
					},
				],
			},
			{
				link: {
					...link,
					core: {
						...link.core,
						hub: {
							toJSON: () => {
								throw new Error(beyond)
							},
						} as unknown as ValidityLink["core"]["hub"],
					},
				},
			},
		]
		for (const edit of cases) {
			const e = await errorOf(build(w, { simulated: sim, node, ...edit }))
			expect(e instanceof ValidityRequestError && e.code).toBe("INPUT_INVALID")
			expect(String(e)).not.toContain(beyond.slice(2))
		}
		expect(reads).toBe(0)
	})

	it("builds from what it was given, whatever the caller changes once it is called", async () => {
		const w = await ragequitWorld(CLASSES)
		const spends = [{ ...w.request.spends[0]! }]
		const outputs = [{ ...w.request.outputs[0]! }]
		const { nullifiers, noteHashes, l2ToL1Msgs } = await simulationOf(w.core, w.request)
		const messages = l2ToL1Msgs.map((m) => ({ ...m, message: { ...m.message } }))
		const simulated = { nullifiers: [...nullifiers], noteHashes: [...noteHashes], l2ToL1Msgs: messages }
		const node = nodeOver(w, () => {
			spends[0]!.value = 1n
			outputs[0]!.value = 1n
		})
		const input = { outputs, exits: w.request.exits, anchor: w.anchor, simulated }
		const pending = ragequitValidityRequest(node, await linkOf(w), spends, input)
		simulated.l2ToL1Msgs[0]!.message.content = Fr.random()
		for (const effects of Object.values(simulated)) effects.length = 0
		const built = await pending
		expect([built.spends[0]!.value, built.outputs[0]!.value]).toEqual([w.request.spends[0]!.value, w.request.outputs[0]!.value])
	})

	it("reads the simulation's effects once, through their elements, so a later change of the caller's is not what it checks", async () => {
		const w = await ragequitWorld(CLASSES)
		const sim = await simulationOf(w.core, w.request)
		const given = [sim.nullifiers[0]!, Fr.random()]
		const read = given.map((n) => n.toBigInt())
		const nullifiers = Object.assign(given, { map: () => read })
		const pending = build(w, { simulated: { ...sim, nullifiers } })
		read[1] = sim.nullifiers[1]!.toBigInt()
		expect(await codeOf(pending)).toBe("INPUT_INVALID")
	})

	it("refuses exactly what the policy refuses, over the world's changes and edits, when the simulation makes the request's parts", async () => {
		type Case = [
			string,
			RagequitChange,
			(w: RagequitWorld) => Partial<Pick<ValidityRequestV1, "spends" | "outputs" | "exits" | "anchor">>,
		]
		const same = () => ({})
		const spendWith = (w: RagequitWorld, c: Partial<SpentNote>) => ({ spends: [{ ...w.request.spends[0]!, ...c }] })
		const creationWith = (w: RagequitWorld, c: Partial<SpentNote["creation"]>) =>
			spendWith(w, { creation: { ...w.request.spends[0]!.creation, ...c } })
		const exitWith = (w: RagequitWorld, c: Partial<ExitEntry>) => ({ exits: [{ ...w.request.exits[0]!, ...c }] })
		const changeWith = (w: RagequitWorld, c: Partial<CreatedNote>) => ({ outputs: [{ ...w.request.outputs[0]!, ...c }] })
		const cases: Case[] = [
			["the world", {}, same],
			["the note at index 0", { heldAt: [0] }, same],
			["T0 in the anchor block", { inAnchor: true }, same],
			["no change", { amounts: [40n] }, same],
			["two exits", { amounts: [10n, 15n] }, same],
			["a creating S1 requiring one of T0's nullifiers", { required: (n) => [n[0]!] }, same],
			["a screened S1 landed at its window's end", { creationLandsAfter: SPEND_WINDOW }, same],
			["a claims S1, long before", { creationKind: "claims", creationLandsAfter: LATER }, same],
			["a ragequit S1, long before", { creationKind: "ragequit", creationLandsAfter: LATER }, same],
			["a screened S1 landed past its window", { creationLandsAfter: SPEND_WINDOW + 1n }, same],
			["T0's block at another archive leaf", { archivedAt: 1n }, same],
			["T0 with no S1", { logs: () => [] }, same],
			["T0 with two S1s", { logs: (l) => [...l, ...l] }, same],
			["an S1 missing a chunk", { logs: (l) => l.slice(0, -1) }, same],
			["an S1 for another link", { s1Core: () => SYNTHETIC_CORE }, same],
			["an S1 under a malleated signature", { signature: malleated }, same],
			["an S1 publishing another key", { signerKey: seededSigner(UNREGISTERED).publicKey }, same],
			["an S1 by an unregistered key", { signer: UNREGISTERED }, same],
			["a note S1 does not list", { listed: () => [Fr.random()] }, same],
			["a note S1 lists twice", { listed: (h) => [h, h] }, same],
			["a note T0 does not hold", { heldAt: [] }, same],
			["a note T0 holds twice", { heldAt: [1, 2] }, same],
			["required nullifiers T0 did not spend", { required: () => [Fr.random()] }, same],
			["an S1 anchored outside the archive", { s1Anchor: () => headerAt(6) }, same],
			["spends of two owners", { coOwner: true }, (w) => ({ spends: [...w.request.spends, w.coSpend!] })],
			[
				"another account's key",
				{},
				(w) => spendWith(w, { binder: { kind: "masterNhk", nhkM: deriveMasterNullifierHidingSecretKey(fixtureSecretKey(1)) } }),
			],
			["a note of another value", {}, (w) => spendWith(w, { value: 41n })],
			[
				"T0's effect at another leaf",
				{},
				(w) => {
					const { tx } = w.request.spends[0]!.creation
					const hints = { ...tx.txEffectsHints, leafIndex: tx.txEffectsHints.leafIndex + 1n }
					return creationWith(w, { tx: { ...tx, txEffectsHints: hints } })
				},
			],
			[
				"the S1 anchor at block 3",
				{},
				(w) => creationWith(w, { s1Anchor: { header: w.block3, siblingPath: w.archive.path(3n) as never } }),
			],
			[
				"the registration at the anchor",
				{},
				(w) =>
					creationWith(w, {
						reg: {
							...w.request.spends[0]!.creation.reg,
							archive: { ...w.request.spends[0]!.creation.reg.archive, header: w.anchor },
						},
					}),
			],
			["the same spend twice", {}, (w) => ({ spends: [w.request.spends[0]!, w.request.spends[0]!] })],
			["change to another owner", {}, (w) => changeWith(w, { owner: AztecAddress.fromStringUnsafe(w.core.hub) })],
			["the change twice", {}, (w) => ({ outputs: [w.request.outputs[0]!, w.request.outputs[0]!] })],
			["change that does not balance", {}, (w) => changeWith(w, { value: 16n })],
			["change of zero", {}, (w) => changeWith(w, { value: 0n })],
			["an exit under another label", {}, (w) => exitWith(w, { parts: [{ ...w.request.exits[0]!.parts[0]!, label: new Fr(7n) }] })],
			["the portal as payee", {}, (w) => exitWith(w, { payee: w.core.portal })],
			["a zero payee", {}, (w) => exitWith(w, { payee: `0x${"0".repeat(40)}` })],
			["a screened exit", {}, (w) => exitWith(w, { kind: "screened" })],
			["no exit", {}, () => ({ exits: [] })],
			["no spend", {}, () => ({ spends: [] })],
			["an exit of two parts", {}, (w) => exitWith(w, { parts: [...w.request.exits[0]!.parts, ...w.request.exits[0]!.parts] })],
			["another anchor", {}, (w) => ({ anchor: w.block4 })],
		]
		const outcomes = await Promise.all(
			cases.map(async ([name, change, edit]) => {
				const w = await ragequitWorld(CLASSES, change)
				const e = edit(w)
				const request = { ...w.request, ...e }
				const policy = await checkValidity(request).then(
					() => "signs",
					(err) => (err instanceof ValidityRefusedError ? err.code : `threw ${err}`),
				)
				const built = await build(w, e).then(
					async (r) =>
						(await checkValidity(r)) && jsonStringify(await wire(r)) === jsonStringify(await wire(request))
							? "signs"
							: "another request",
					(err) => (err instanceof ValidityRequestError ? (err.refusal ?? err.code) : `threw ${err}`),
				)
				return { name, policy, built }
			}),
		)
		const wrong = outcomes.filter(
			(o) =>
				(o.policy === "signs") !== (o.built === "signs") ||
				!(o.built === "signs" || ["INPUT_INVALID", "PENDING_SPEND", o.policy].includes(o.built)),
		)
		expect(wrong).toEqual([])
		const policyRefused = outcomes.filter((o) => o.built !== "signs" && o.built === o.policy)
		expect(outcomes.filter((o) => o.built === "signs").length).toBe(9)
		expect(policyRefused.length).toBeGreaterThan(20)
	}, 60_000)
})
