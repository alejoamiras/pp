import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { aspLeaf, buildLeanImt, combinedPath, combineRoots, type LabelPath, POOL_SIDE } from "@pp/bridge-spec"
import { type AspRecordV1, aspRecordDigestV1 } from "@pp/bridge-spec/aztec/asp-record"
import { assertLeanImtMemberOf } from "@pp/bridge-spec/lean-imt-path"
import { type RagequitWorld, ragequitWorld } from "@pp/tee-policy/fixtures/ragequit-world"
import { seededSigner } from "@pp/tee-policy/fixtures/synthetic"
import type { AspLiveness, CreatedNote, SpentNote, ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { labelledTokenArtifact, tokenBridgeHubArtifact } from "../../artifacts"
import { codeOf, errorOf, linkOf, nodeOver, simulationOf, wire } from "../../test/spend-world"
import type { SimulatedEffects } from "./effects"
import { ValidityRequestError } from "./errors"
import { type ScreenedRequestInput, screenedValidityRequest } from "./screened"
import type { WitnessNode } from "./witness"

/** The policy the builder runs last: a recorder that signs anything, unless a case asks for the real one. */
const policy = vi.hoisted(() => ({ real: false, seen: [] as unknown[] }))
vi.mock("@pp/tee-policy/validity", async (actual) => {
	const real = await actual<typeof import("@pp/tee-policy/validity")>()
	return {
		...real,
		checkValidity: async (r: ValidityRequestV1) => {
			policy.seen.push(r)
			return policy.real ? real.checkValidity(r) : undefined
		},
	}
})

beforeEach(() => {
	policy.real = false
	policy.seen = []
})

const CLASSES = { hub: tokenBridgeHubArtifact, token: labelledTokenArtifact }
const RECIPIENT = AztecAddress.fromStringUnsafe(`0x${"0e".repeat(31)}01`)
const ASP_KEY = seededSigner("pp.fixture.asp.signer.v1")

/** The ASP's tree: the pool list holds the world's label among others, the birth list two labels of its own. */
function aspOf(w: RagequitWorld) {
	const label = w.request.spends[0]!.label.toBigInt()
	const listed = [7n, label, 9n]
	const pool = buildLeanImt(listed.map(aspLeaf))
	const birth = buildLeanImt([11n, 12n].map(aspLeaf))
	const record: AspRecordV1 = {
		sequence: 3n,
		poolRoot: pool.root,
		birthRoot: birth.root,
		l1Block: 100n,
		rootTime: 1_800_000_000n,
		root: combineRoots(pool.root, birth.root),
		priorRoot: 0n,
	}
	const signedAt = record.rootTime + 60n
	const binding = { chainId: w.core.chainId, rollupVersion: w.core.rollupVersion, registry: w.core.hub }
	const liveness: AspLiveness = { record, signedAt, signature: ASP_KEY.sign(aspRecordDigestV1(binding, record, signedAt)) }
	const paths = new Map<bigint, LabelPath>(listed.map((l, i) => [l, combinedPath(pool.path(i), POOL_SIDE, birth.root)]))
	return { label, liveness, paths, record }
}

/** A screened transfer of 25 of the world's 40 to `RECIPIENT`, its change of 15 back to the owner. */
function transferOf(w: RagequitWorld): CreatedNote[] {
	const change = w.request.outputs[0]!
	return [{ owner: RECIPIENT, label: change.label, value: 25n, randomness: new Fr(0x7e1n) }, change]
}

type Edit = Partial<ScreenedRequestInput> & { spends?: readonly SpentNote[]; node?: WitnessNode; messages?: readonly (() => bigint)[] }

/** The builder over `w`'s link and node for a transfer of `w`'s spend, with `edit`'s parts and, unless given, a simulation of them. */
async function build(w: RagequitWorld, edit: Edit = {}) {
	const { spends = w.request.spends, outputs = transferOf(w), anchor = w.anchor, asp = aspOf(w) } = edit
	const simulated = edit.simulated ?? (await simulationOf(w.core, { spends, outputs, contents: edit.messages ?? [] }))
	return screenedValidityRequest(edit.node ?? nodeOver(w), await linkOf(w), spends, { outputs, anchor, simulated, asp })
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

	it("carries one member for a label two spends share", async () => {
		const w = await ragequitWorld(CLASSES, { coOwner: true })
		const spends = [w.request.spends[0]!, w.coSpend!]
		const change = w.request.outputs[0]!
		const outputs = [{ ...change, owner: RECIPIENT, value: 80n - change.value }, change]
		const built = await build(w, { spends, outputs })
		expect(built.spends).toHaveLength(2)
		expect(built.asp!.members.map((m) => m.label.toBigInt())).toEqual([aspOf(w).label])
	})

	it("refuses a spend whose label the caller holds no path for as ASP_PATH_MISSING, before it reads the node", async () => {
		const w = await ragequitWorld(CLASSES)
		const asp = aspOf(w)
		let reads = 0
		const node = nodeOver(w, () => reads++)
		const paths = new Map([...asp.paths].filter(([l]) => l !== asp.label))
		expect(await codeOf(build(w, { node, asp: { ...asp, paths } }))).toBe("ASP_PATH_MISSING")
		expect([reads, policy.seen.length]).toEqual([0, 0])
	})

	it("refuses a simulation the transfer does not match: a message sent, an output it holds no hash for, a nullifier no spend makes", async () => {
		const w = await ragequitWorld(CLASSES)
		const outputs = transferOf(w)
		const sim = await simulationOf(w.core, { spends: w.request.spends, outputs, contents: [] })
		const cases: [string, Edit, string][] = [
			["a message to the portal", { messages: [() => 1n] }, "INPUT_INVALID"],
			["no hash for the recipient's note", { simulated: { ...sim, noteHashes: sim.noteHashes.slice(1) } }, "PENDING_SPEND"],
			["the outputs in another order", { outputs: [...outputs].reverse(), simulated: sim }, "INPUT_INVALID"],
			["a nullifier no spend makes", { simulated: { ...sim, nullifiers: [...sim.nullifiers, Fr.random()] } }, "INPUT_INVALID"],
			["no spend", { spends: [] }, "INPUT_INVALID"],
		]
		const got = await Promise.all(cases.map(([, edit]) => codeOf(build(w, edit))))
		expect(Object.fromEntries(cases.map(([name], i) => [name, got[i]]))).toEqual(Object.fromEntries(cases.map(([n, , c]) => [n, c])))
		expect(policy.seen).toEqual([])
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

	it("builds from what it was given, whatever the caller changes once it is called", async () => {
		const w = await ragequitWorld(CLASSES)
		const asp = aspOf(w)
		const paths = new Map(asp.paths)
		const liveness = { ...asp.liveness, record: { ...asp.liveness.record } }
		const outputs = transferOf(w).map((o) => ({ ...o }))
		const simulated: SimulatedEffects = await simulationOf(w.core, { spends: w.request.spends, outputs, contents: [] })
		const node = nodeOver(w, () => {
			paths.clear()
			liveness.record.root = 1n
			outputs[0]!.value = 1n
		})
		const built = await build(w, { node, outputs, simulated, asp: { liveness, paths } })
		expect([built.asp!.members.length, built.asp!.liveness.record.root, built.outputs[0]!.value]).toEqual([1, asp.record.root, 25n])
	})

	it("is refused S1_KIND_UNSIGNED by today's policy, until the policy signs the screened kind", async () => {
		policy.real = true
		expect(await codeOf(build(await ragequitWorld(CLASSES)))).toBe("POLICY_REFUSED S1_KIND_UNSIGNED")
	})
})
