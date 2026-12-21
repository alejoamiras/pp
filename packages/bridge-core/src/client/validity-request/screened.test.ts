import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { getContractClassFromArtifact } from "@aztec-labs/stdlib/contract"
import { aspLeaf, buildLeanImt, combinedPath, combineRoots, exitContentV1, type LabelPath, POOL_SIDE } from "@pp/bridge-spec"
import { type AspRecordV1, aspRecordDigestV1 } from "@pp/bridge-spec/aztec/asp-record"
import { assertLeanImtMemberOf } from "@pp/bridge-spec/lean-imt-path"
import { type RagequitWorld, ragequitWorld } from "@pp/tee-policy/fixtures/ragequit-world"
import { seededSigner } from "@pp/tee-policy/fixtures/synthetic"
import type { AspLiveness, CreatedNote, ExitEntry, SpentNote, ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { labelledTokenArtifact, tokenBridgeHubArtifact } from "../../artifacts"
import { codeOf, errorOf, linkOf, nodeOver, type SideEffects, simulationOf, wire, yieldingFirst } from "../../test/spend-world"
import type { SimulatedEffects } from "./effects"
import { ValidityRequestError } from "./errors"
import { type ScreenedRequestInput, screenedValidityRequest } from "./screened"
import type { WitnessNode } from "./witness"

/** The policy the builder runs last: a recorder that signs anything, unless a case asks for the real one. */
const policy = vi.hoisted(() => ({ real: false, fault: false, seen: [] as unknown[] }))
vi.mock("@pp/tee-policy/validity", async (actual) => {
	const real = await actual<typeof import("@pp/tee-policy/validity")>()
	return {
		...real,
		checkValidity: async (r: ValidityRequestV1) => {
			policy.seen.push(r)
			if (policy.fault) throw new Error("the policy's own fault")
			return policy.real ? real.checkValidity(r) : undefined
		},
	}
})

beforeEach(() => {
	policy.real = false
	policy.fault = false
	policy.seen = []
})

const CLASSES = { hub: tokenBridgeHubArtifact, token: labelledTokenArtifact }
const RECIPIENT = AztecAddress.fromStringUnsafe(`0x${"0e".repeat(31)}01`)
const ASP_KEY = seededSigner("pp.fixture.asp.signer.v1")
const CO_LABEL = 0xc01abe1n
const PAYEE = `0x${"bb".repeat(20)}` as const

/** The ASP's tree: the pool list holds the world's label among others, the birth list two labels of its own. */
function aspOf(w: RagequitWorld) {
	const label = w.request.spends[0]!.label.toBigInt()
	const listed = [7n, label, CO_LABEL, 9n]
	const pool = buildLeanImt(listed.map(aspLeaf))
	const birth = buildLeanImt([11n, 12n].map(aspLeaf))
	const record: AspRecordV1 = {
		sequence: 3n,
		poolRoot: pool.root,
		birthRoot: birth.root,
		l1Block: 100n,
		rootTime: w.anchor.globalVariables.timestamp - 90n,
		root: combineRoots(pool.root, birth.root),
		priorRoot: 0n,
	}
	const signedAt = record.rootTime + 30n
	const binding = { chainId: w.core.chainId, rollupVersion: w.core.rollupVersion, registry: w.registry }
	const liveness: AspLiveness = { record, signedAt, signature: ASP_KEY.sign(aspRecordDigestV1(binding, record, signedAt)) }
	const paths = new Map<bigint, LabelPath>(listed.map((l, i) => [l, combinedPath(pool.path(i), POOL_SIDE, birth.root)]))
	return { label, liveness, paths, record }
}

/** A screened transfer of 25 of the world's 40 to `RECIPIENT`, its change of 15 back to the owner. */
function transferOf(w: RagequitWorld): CreatedNote[] {
	const change = w.request.outputs[0]!
	return [{ owner: RECIPIENT, label: change.label, value: 25n, randomness: new Fr(0x7e1n) }, change]
}

/** A transfer from the world's two spends: each label's 40 split between `RECIPIENT` and its owner's change of 15. */
function pairOutputs(w: RagequitWorld): CreatedNote[] {
	const [mine, theirs] = [w.request.spends[0]!, w.coSpend!]
	const change = w.request.outputs[0]!
	const paid = (s: SpentNote, r: bigint) => ({ owner: RECIPIENT, label: s.label, value: 25n, randomness: new Fr(r) })
	return [
		paid(mine, 0x7e1n),
		paid(theirs, 0x7e2n),
		change,
		{ ...change, owner: theirs.owner.address, label: theirs.label, randomness: new Fr(0x7e3n) },
	]
}

type Edit = Partial<ScreenedRequestInput> & { spends?: readonly SpentNote[]; node?: WitnessNode; messages?: readonly (() => bigint)[] }

/** The builder over `w`'s link and node for a transfer of `w`'s spend, with `edit`'s parts and, unless given, a simulation of them. */
async function build(w: RagequitWorld, edit: Edit = {}) {
	const { spends = w.request.spends, outputs = transferOf(w), anchor = w.anchor, asp = aspOf(w) } = edit
	const simulated = edit.simulated ?? (await simulationOf(w.core, { spends, outputs, contents: edit.messages ?? [] }))
	return screenedValidityRequest(edit.node ?? nodeOver(w), await linkOf(w), spends, {
		outputs,
		anchor,
		simulated,
		asp,
		exits: edit.exits,
	})
}

const folds = (r: ValidityRequestV1, root: bigint) =>
	r.asp!.members.map((m) =>
		assertLeanImtMemberOf(aspLeaf(m.label.toBigInt()), { ...m.path, siblings: m.path.siblings.map((s) => s.toBigInt()) }, root, 0n),
	)

describe("screenedValidityRequest", () => {
	it("hands the policy the transfer's spend and outputs, no exit, and the record with the spend's label's path, which folds to its root", async () => {
		const w = await ragequitWorld(CLASSES)
		const { liveness, label, record } = aspOf(w)
		const outputs = transferOf(w)
		const siloed = await simulationOf(w.core, { spends: w.request.spends, outputs, contents: [] }, true)
		for (const simulated of [undefined, siloed]) {
			policy.seen = []
			const built = await build(w, { outputs, ...(simulated && { simulated }) })
			const expected = { ...w.request, kind: "screened", outputs, exits: [], asp: { liveness, members: built.asp!.members } }
			expect(await wire(built)).toEqual(await wire(expected))
			expect(policy.seen).toEqual([built])
			expect(built.asp!.members.map((m) => m.label.toBigInt())).toEqual([label])
			expect(folds(built, record.root)).toEqual([record.root])
		}
	})

	it("carries one member per distinct label, in the order the spends first carry it, each folding to the record's root", async () => {
		const shared = await ragequitWorld(CLASSES, { coOwner: true })
		const two = await ragequitWorld(CLASSES, { coOwner: true, coLabel: CO_LABEL })
		const label = aspOf(two).label
		const cases: [RagequitWorld, (w: RagequitWorld) => SpentNote[], bigint[]][] = [
			[shared, (w) => [w.request.spends[0]!, w.coSpend!], [label]],
			[two, (w) => [w.request.spends[0]!, w.coSpend!], [label, CO_LABEL]],
			[two, (w) => [w.coSpend!, w.request.spends[0]!], [CO_LABEL, label]],
		]
		for (const [w, spendsOf, labels] of cases) {
			const spends = spendsOf(w)
			const built = await build(w, { spends, outputs: pairOutputs(w) })
			expect(built.spends.map((s) => s.label.toBigInt())).toEqual(spends.map((s) => s.label.toBigInt()))
			expect(built.asp!.members.map((m) => m.label.toBigInt())).toEqual(labels)
			expect(folds(built, aspOf(w).record.root)).toEqual(labels.map(() => aspOf(w).record.root))
		}
	})

	it("refuses a spend whose label the caller holds no path for as ASP_PATH_MISSING, before it reads the node", async () => {
		const w = await ragequitWorld(CLASSES)
		const asp = aspOf(w)
		let reads = 0
		const node = nodeOver(w, () => reads++)
		const paths = new Map([...asp.paths].filter(([l]) => l !== asp.label))
		expect(await codeOf(build(w, { node, asp: { ...asp, paths } }))).toBe("ASP_PATH_MISSING")
		const two = await ragequitWorld(CLASSES, { coOwner: true, coLabel: CO_LABEL })
		const twoAsp = aspOf(two)
		const onlyFirst = new Map([...twoAsp.paths].filter(([l]) => l !== CO_LABEL))
		const spends = [two.request.spends[0]!, two.coSpend!]
		const missing = build(two, {
			node: nodeOver(two, () => reads++),
			spends,
			outputs: pairOutputs(two),
			asp: { ...twoAsp, paths: onlyFirst },
		})
		expect(await codeOf(missing)).toBe("ASP_PATH_MISSING")
		expect([reads, policy.seen.length]).toEqual([0, 0])
	})

	it("admits what a transfer makes besides its parts: delivery and handshake nullifiers, a handshake note, constructor nullifiers", async () => {
		const w = await ragequitWorld(CLASSES)
		const outputs = transferOf(w)
		const sides: [string, SideEffects][] = [
			["a sequence nullifier per delivery", { deliveries: 2 }],
			["a first contact's handshake note and nullifier", { handshake: true, deliveries: 1 }],
			["an undeployed account's constructor nullifiers", { deploys: true }],
			["all of them", { deliveries: 2, handshake: true, deploys: true }],
		]
		const expected = await wire(await build(w, { outputs }))
		for (const [name, s] of sides) {
			for (const siloed of [false, true]) {
				const simulated = await simulationOf(w.core, { spends: w.request.spends, outputs, contents: [], sides: s }, siloed)
				expect([name, await wire(await build(w, { outputs, simulated }))]).toEqual([name, expected])
			}
		}
		const siloed = await simulationOf(w.core, { spends: w.request.spends, outputs, contents: [] }, true)
		const full = (n: number) => Array.from({ length: n }, () => Fr.random())
		const fullest = {
			nullifiers: [...siloed.nullifiers, ...full(64 - siloed.nullifiers.length)],
			noteHashes: [...full(64 - siloed.noteHashes.length), ...siloed.noteHashes],
		}
		expect(await wire(await build(w, { outputs, simulated: { ...siloed, ...fullest } }))).toEqual(expected)
		const reordered = await simulationOf(w.core, { spends: w.request.spends, outputs: [...outputs].reverse(), contents: [] })
		expect((await build(w, { outputs, simulated: reordered })).outputs).toEqual(outputs)
	})

	it("refuses a simulation the policy would refuse a later spend under, or that sends a message, with no node read", async () => {
		const w = await ragequitWorld(CLASSES)
		const outputs = transferOf(w)
		const sides = { deliveries: 1, handshake: true, deploys: true }
		const sim = await simulationOf(w.core, { spends: w.request.spends, outputs, contents: [], sides })
		const spent = sim.nullifiers[3]!
		const others = sim.nullifiers.filter((n) => n !== spent)
		const siloed = await simulationOf(w.core, { spends: w.request.spends, outputs, contents: [] }, true)
		// The whole note to the recipient: one output, whose siloed hash past index 63 needs no nonce to match.
		const whole = { ...outputs[0]!, value: 40n }
		const alone = await simulationOf(w.core, { spends: w.request.spends, outputs: [whole], contents: [] }, true)
		let reads = 0
		const node = nodeOver(w, () => reads++)
		const many = (n: number) => Array.from({ length: n }, () => Fr.random())
		const sent = await simulationOf(w.core, { spends: w.request.spends, outputs, contents: [() => 1n] })
		const cases: [string, Edit, string][] = [
			["no nullifier for the spend", { simulated: { ...sim, nullifiers: others } }, "INPUT_INVALID"],
			[
				"the spend's nullifier only as the transaction's own",
				{ simulated: { ...sim, nullifiers: [spent, ...others.slice(1)] } },
				"INPUT_INVALID",
			],
			["the spend's nullifier made twice", { simulated: { ...sim, nullifiers: [...sim.nullifiers, spent] } }, "INPUT_INVALID"],
			[
				"no hash for the recipient's note",
				{ simulated: { ...sim, noteHashes: sim.noteHashes.filter((_, j) => j !== 1) } },
				"PENDING_SPEND",
			],
			[
				"the recipient's note held twice",
				{ simulated: { ...siloed, noteHashes: [...siloed.noteHashes, siloed.noteHashes[0]!] } },
				"INPUT_INVALID",
			],
			["a message to the portal", { messages: [() => 1n] }, "INPUT_INVALID"],
			[
				"the spend's nullifier made twice, the second past what the array's iterator yields",
				{ simulated: { ...sim, nullifiers: yieldingFirst([...sim.nullifiers, spent], sim.nullifiers.length) } },
				"INPUT_INVALID",
			],
			[
				"the recipient's note held twice, the second past what the array's iterator yields",
				{
					simulated: {
						...siloed,
						noteHashes: yieldingFirst([...siloed.noteHashes, siloed.noteHashes[0]!], siloed.noteHashes.length),
					},
				},
				"INPUT_INVALID",
			],
			[
				"a message the array's iterator does not yield",
				{ simulated: { ...sim, l2ToL1Msgs: yieldingFirst(sent.l2ToL1Msgs, 0) } },
				"INPUT_INVALID",
			],
			["no spend", { spends: [] }, "INPUT_INVALID"],
			[
				"65 nullifiers",
				{ simulated: { ...sim, nullifiers: [...sim.nullifiers, ...many(65 - sim.nullifiers.length)] } },
				"INPUT_INVALID",
			],
			[
				"65 note hashes, the one output's siloed hash last",
				{ outputs: [whole], simulated: { ...alone, noteHashes: [...many(64), ...alone.noteHashes] } },
				"INPUT_INVALID",
			],
		]
		const got = await Promise.all(cases.map(([, edit]) => codeOf(build(w, { node, ...edit }))))
		expect(Object.fromEntries(cases.map(([name], i) => [name, got[i]]))).toEqual(Object.fromEntries(cases.map(([n, , c]) => [n, c])))
		expect([reads, policy.seen.length]).toEqual([0, 0])
	})

	it("refuses a path or record out of its range as INPUT_INVALID naming no value", async () => {
		const w = await ragequitWorld(CLASSES)
		const asp = aspOf(w)
		const beyond = 2n ** 254n + 0xbe40dn
		const path = asp.paths.get(asp.label)!
		const cases: ScreenedRequestInput["asp"][] = [
			{ ...asp, paths: new Map([[asp.label, { ...path, siblings: [beyond, ...path.siblings.slice(1)] }]]) },
			{ ...asp, liveness: { ...asp.liveness, record: { ...asp.liveness.record, sequence: beyond } } },
		]
		for (const a of cases) {
			const e = await errorOf(build(w, { asp: a }))
			expect(e instanceof ValidityRequestError && e.code).toBe("INPUT_INVALID")
			expect(String(e)).not.toContain(beyond.toString(16))
		}
	})

	it("builds from what it was given, whatever the caller changes once it is called, at once or during the node read", async () => {
		const w = await ragequitWorld(CLASSES)
		const asp = aspOf(w)
		const paths = new Map(asp.paths)
		const liveness = { ...asp.liveness, record: { ...asp.liveness.record } }
		const outputs = transferOf(w).map((o) => ({ ...o }))
		const spends = [{ ...w.request.spends[0]! }]
		const { nullifiers, noteHashes, l2ToL1Msgs } = await simulationOf(w.core, { spends, outputs, contents: [] })
		const simulated = { nullifiers: [...nullifiers], noteHashes: [...noteHashes], l2ToL1Msgs: [...l2ToL1Msgs] }
		const node = nodeOver(w, () => {
			liveness.record.root = 1n
			outputs[0]!.value = 1n
		})
		const link = await linkOf(w)
		const pending = screenedValidityRequest(node, link, spends, { outputs, anchor: w.anchor, simulated, asp: { liveness, paths } })
		;(link.registerKey as unknown as { asBigInt: bigint }).asBigInt = 1n
		paths.clear()
		spends[0]!.value = 1n
		liveness.signedAt = 0n
		for (const effects of Object.values(simulated)) effects.length = 0
		const built = await pending
		expect([built.asp!.members.length, built.spends[0]!.value, built.outputs[0]!.value]).toEqual([1, w.request.spends[0]!.value, 25n])
		expect([built.asp!.liveness.record.root, built.asp!.liveness.signedAt]).toEqual([asp.record.root, asp.liveness.signedAt])
	})

	it("turns what the caller's objects throw, or the policy's fault, into a fresh INPUT_INVALID naming nothing", async () => {
		const w = await ragequitWorld(CLASSES)
		const [spend] = w.request.spends as [SpentNote]
		const outputs = transferOf(w)
		const sim = await simulationOf(w.core, { spends: [spend], outputs, contents: [] })
		const secret = "5ec2e7"
		const leak = () => {
			throw Object.assign(new ValidityRequestError("NODE_INCONSISTENT"), { message: secret })
		}
		const trap = { toBigInt: () => ({ toString: leak }) } as unknown as Fr
		const link = await linkOf(w)
		let reads = 0
		const node = nodeOver(w, () => reads++)
		const run = (s: readonly SpentNote[], simulated: SimulatedEffects, l = link) =>
			screenedValidityRequest(node, l, s, { outputs, anchor: w.anchor, simulated, asp: aspOf(w) })
		// Each run starts when the loop reaches it: one started early can reject before it is awaited, unhandled.
		const thrown = [
			() => run([spend], { ...sim, nullifiers: [trap, ...sim.nullifiers.slice(1)] }),
			() => run([spend], { ...sim, noteHashes: [trap, ...sim.noteHashes] }),
			() => run([Object.defineProperty({ ...spend }, "value", { enumerable: true, get: leak })], sim),
			() => run([spend], sim, { ...link, registerKey: trap }),
			() => run([spend], sim, { ...link, registerKey: { toBigInt: leak } as unknown as Fr }),
		]
		for (const p of thrown) {
			const e = await errorOf(p())
			expect([e instanceof ValidityRequestError && e.code, String(e).includes(secret)]).toEqual(["INPUT_INVALID", false])
		}
		expect([reads, policy.seen.length]).toEqual([0, 0])
		policy.fault = true
		expect(await codeOf(run([spend], sim))).toBe("INPUT_INVALID")
	})

	it("reads each spend once, and holds no array of the caller's past the call", async () => {
		const w = await ragequitWorld(CLASSES)
		const [spend] = w.request.spends as [SpentNote]
		let reads = 0
		const shifting = Object.defineProperty({ ...spend }, "label", {
			enumerable: true,
			get: () => (reads++ === 0 ? spend.label : new Fr(CO_LABEL)),
		})
		const outputs = transferOf(w)
		const simulated = await simulationOf(w.core, { spends: [spend], outputs, contents: [] })
		const built = await build(w, { spends: [shifting], outputs, simulated })
		expect([reads, built.spends[0]!.label, built.asp!.members[0]!.label]).toEqual([1, spend.label, spend.label])

		const sent = await simulationOf(w.core, { spends: [spend], outputs, contents: [() => 1n] })
		let kept: unknown[] = []
		const messages = Object.assign([...sent.l2ToL1Msgs], {
			map(f: (m: unknown, i: number, a: unknown[]) => unknown) {
				kept = Array.prototype.map.call(this, f) as unknown[]
				return kept
			},
		})
		const input = { outputs, anchor: w.anchor, simulated: { ...sent, l2ToL1Msgs: messages }, asp: aspOf(w) }
		const pending = screenedValidityRequest(nodeOver(w), await linkOf(w), [spend], input)
		kept.length = 0
		expect(await codeOf(pending)).toBe("INPUT_INVALID")
	})

	it("carries an exit_private's and an exit_private_pair's exit, each one message for its parts' sum, which the policy signs", async () => {
		policy.real = true
		const tokenClass = (await getContractClassFromArtifact(labelledTokenArtifact)).id
		const w = await ragequitWorld(CLASSES, { tokenClass, coOwner: true, coAccount: 0, coLabel: CO_LABEL })
		const [mine, theirs] = [w.request.spends[0]!, w.coSpend!]
		const change = (s: SpentNote, value: bigint, r: bigint): CreatedNote => ({
			owner: s.owner.address,
			label: s.label,
			value,
			randomness: new Fr(r),
		})
		const part = (s: SpentNote, amount: bigint) => ({ label: s.label, amount })
		const one: ExitEntry = { kind: "screened", payee: PAYEE, parts: [part(mine, 25n)] }
		const pair: ExitEntry = { kind: "screened", payee: PAYEE, parts: [part(mine, 25n), part(theirs, 10n)] }
		const cases: [ExitEntry, SpentNote[], CreatedNote[], bigint][] = [
			[one, [mine], [change(mine, 15n, 0x7e1n)], 25n],
			[pair, [mine, theirs], [change(mine, 15n, 0x7e1n), change(theirs, 30n, 0x7e2n)], 35n],
		]
		for (const [exit, spends, outputs, amount] of cases) {
			const messages = [() => exitContentV1({ payee: PAYEE, amount })]
			const built = await build(w, { spends, outputs, exits: [exit], messages })
			expect(await wire(built)).toEqual(await wire({ ...built, exits: [exit] }))
			expect(built.exits).toHaveLength(1)
		}
	})

	it("refuses an exit whose message the simulation does not send, one not screened, or one with no part or a part of 0, before the policy", async () => {
		const w = await ragequitWorld(CLASSES)
		const spend = w.request.spends[0]!
		const outputs: CreatedNote[] = [{ ...w.request.outputs[0]!, value: 15n }]
		const screened = (amount: bigint, parts = [{ label: spend.label, amount }]): ExitEntry => ({
			kind: "screened",
			payee: PAYEE,
			parts,
		})
		const sent = (amount: bigint) => [() => exitContentV1({ payee: PAYEE, amount })]
		const cases: [string, ExitEntry, (() => bigint)[]][] = [
			["a message for another amount", screened(25n), sent(24n)],
			["no message", screened(25n), []],
			["a ragequit's exit, its message the screened one", { ...screened(25n), kind: "ragequit" }, sent(25n)],
			// The helper drops a message whose content throws, so a message for 0 is written as its content.
			["an exit of no part, its message for 0", screened(0n, []), [() => 0n]],
			[
				"a pair one of whose parts is 0, its message for the sum",
				screened(0n, [
					{ label: spend.label, amount: 0n },
					{ label: spend.label, amount: 25n },
				]),
				sent(25n),
			],
		]
		const codes = await Promise.all(cases.map(([, exit, messages]) => codeOf(build(w, { outputs, exits: [exit], messages }))))
		expect(Object.fromEntries(cases.map(([name], i) => [name, codes[i]]))).toEqual(
			Object.fromEntries(cases.map(([name]) => [name, "INPUT_INVALID"])),
		)
		expect(policy.seen).toEqual([])
	})

	it("is signed by the policy for the compiled token's class, and refused S1_SCREENED_CLASS for another", async () => {
		policy.real = true
		const tokenClass = (await getContractClassFromArtifact(labelledTokenArtifact)).id
		const listed = await ragequitWorld(CLASSES, { tokenClass })
		expect(await codeOf(build(listed))).toBeUndefined()
		expect(await codeOf(build(await ragequitWorld(CLASSES)))).toBe("POLICY_REFUSED S1_SCREENED_CLASS")
	})
})
