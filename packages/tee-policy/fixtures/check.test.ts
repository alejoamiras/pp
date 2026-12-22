import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { ARCHIVE_HEIGHT } from "@aztec-labs/constants"
import { type ContractArtifact, loadContractArtifact } from "@aztec-labs/stdlib/abi"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { GrumpkinScalar } from "@aztec-labs/foundation/curves/grumpkin"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { MembershipWitness } from "@aztec-labs/foundation/trees"
import { MAX_DEPTH } from "@pp/bridge-spec"
import { describe, expect, it } from "vitest"
import type { ExitEntry, SettleRequestV2, ValidityRequestV1 } from "../src/policy-signer"
import type { SettleRefusal, ValidityRefusal } from "../src/refusals"
import { LABEL_PATH_MAX_SIBLINGS } from "../src/requests"
import { fixtureNhkMs } from "./accounts"
import {
	canonicalText,
	chainProblems,
	fileProblems,
	foreignKeys,
	listProblems,
	replayProblems,
	scenarioProblems,
	settledProblems,
	settleHintProblems,
} from "./check"
import { PENDING } from "./pending"
import { ragequitWorld } from "./ragequit-world"
import type { Scenario } from "./scenarios"
import { type Recording, RECORDINGS, RecordingSchema, type RecordingSpec } from "./schema"
import { SYNTHETIC_CORE, settleWorld } from "./synthetic"

const DIR = import.meta.dirname
/** The committed recordings, read once so the suite's title can say how many it checks. */
const FILES = readdirSync(DIR).filter((f) => f.endsWith(".json"))

/** The committed recordings, parsed. */
const committed = () => Promise.all(FILES.map((f) => RecordingSchema.parseAsync(JSON.parse(readFileSync(join(DIR, f), "utf8")))))

/** A settle request whose every part folds to its root, from the shared synthetic world. */
const settleRequest = async (): Promise<SettleRequestV2> => (await settleWorld(SYNTHETIC_CORE)).request

/** `path` with its first sibling changed, so it folds to another root. */
const bump = (path: readonly Fr[]) => [path[0]!.add(Fr.ONE), ...path.slice(1)] as never

/** For a synthetic request that stands in for a recording: these tests hold it to the other checks. */
const ANY: Scenario = { claim: "any request", holds: async () => true }

const SPEC: RecordingSpec = { name: "s2-exit-private", method: "cosignSettle", expect: "accepted", scenario: ANY }

const artifact = (path: string): ContractArtifact =>
	loadContractArtifact(JSON.parse(readFileSync(new URL(`../../../contracts/bridge/aztec/${path}`, import.meta.url), "utf8")))

/** A ragequit request of fixture account 0's note that `checkValidity` accepts, from the synthetic ragequit world. */
const validityRequest = async (): Promise<ValidityRequestV1> =>
	(
		await ragequitWorld({
			hub: artifact("token_bridge_hub/target/token_bridge_hub_contract-TokenBridgeHub.json"),
			token: artifact("labelled_token/target/labelled_token-LabelledToken.json"),
		})
	).request

describe("fixtures:check", () => {
	it(`checks and replays the ${FILES.length} committed recordings; ${PENDING.length} of ${RECORDINGS.length} are pending`, async () => {
		console.info(`fixtures:check: ${FILES.length} recorded, ${PENDING.length} of ${RECORDINGS.length} pending`)
		const problems = await Promise.all(FILES.map((f) => fileProblems(f.slice(0, -5), readFileSync(join(DIR, f), "utf8"), RECORDINGS)))
		const listed = listProblems(
			FILES.map((f) => f.slice(0, -5)),
			PENDING,
			RECORDINGS,
		)
		expect([...problems.flat(), ...listed]).toEqual([])
	})

	it("refuses each committed recording under every other name of its method, as that name's scenario", async () => {
		const held: string[] = []
		for (const r of await committed())
			for (const spec of RECORDINGS.filter((s) => s.method === r.method && s.name !== r.name))
				if ((await scenarioProblems({ ...r, name: spec.name }, spec)).length === 0) held.push(`${r.name} as ${spec.name}`)
		expect(held).toEqual([])
		// One swap through the whole check: the files' other checks still pass, so the scenario alone refuses it.
		const second = readFileSync(join(DIR, "s2-identical-exits-second.json"), "utf8")
		const swapped = second.replace('"name": "s2-identical-exits-second"', '"name": "s2-identical-exits-first"')
		expect(await fileProblems("s2-identical-exits-first", swapped, RECORDINGS)).toEqual([
			"s2-identical-exits-first does not carry its scenario: the settle of the first of two identical ragequit messages",
		])
	})

	it("refuses a transfer that leaves a label behind or reaches two accounts, an exit beside a transfer, and two spends", async () => {
		const all = await committed()
		type Validity = Extract<Recording, { method: "signValidity" }>
		const recording = (name: string) => all.find((r) => r.name === name) as Validity
		const request = (name: string) => recording(name).request
		const holds = (name: string, q: Validity["request"]) =>
			RECORDINGS.find((s) => s.name === name)!.scenario.holds({ ...recording(name), request: q })
		const third = AztecAddress.fromNumberUnsafe(0xdead)
		const pair = request("s1-transfer-pair")
		const sent = pair.outputs.find((o) => !o.owner.equals(pair.spends[0]!.owner.address))!
		const resend = (owner: AztecAddress) => ({ ...pair, outputs: pair.outputs.map((o) => (o === sent ? { ...o, owner } : o)) })
		const exit = request("s1-exit-private")
		const exitPair = request("s1-exit-private-pair")
		const [first] = exitPair.exits as [ExitEntry]
		const ragequit = request("s1-ragequit")
		expect(
			await Promise.all([
				holds("s1-transfer-pair", resend(pair.spends[0]!.owner.address)),
				holds("s1-transfer-pair", resend(third)),
				holds("s1-exit-private", { ...exit, outputs: [...exit.outputs, { ...exit.outputs[0]!, owner: third }] }),
				holds("s1-exit-private-pair", {
					...exitPair,
					exits: [{ ...first, parts: first.parts.map((p) => ({ ...p, label: first.parts[0]!.label })) }],
				}),
				holds("s1-ragequit", { ...ragequit, spends: [...ragequit.spends, ragequit.spends[0]!] }),
			]),
		).toEqual([false, false, false, false, false])
	})

	it("holds each committed settle to the S1 of the validity recording it settles", async () => {
		const all = await committed()
		expect(await settledProblems(all, RECORDINGS)).toEqual([])
		const elsewhere = RECORDINGS.map((s) => (s.name === "s2-ragequit" ? { ...s, settles: "s1-exit-private" } : s))
		expect(await settledProblems(all, elsewhere)).toEqual(["s2-ragequit does not publish the S1 of s1-exit-private"])
		const alone = all.filter((r) => r.name !== "s1-ragequit")
		expect(await settledProblems(alone, RECORDINGS)).toEqual(["s2-ragequit settles s1-ragequit, which is not here"])
	})

	it("refuses a recording of any chain but the local one", async () => {
		const request = await settleRequest()
		const recording = (chainId: bigint) => ({ ...SPEC, request: { ...request, core: { ...request.core, chainId } } }) as Recording
		expect(chainProblems(recording(31337n))).toEqual([])
		expect(chainProblems(recording(1n))).toEqual([`${SPEC.name} is not of the local chain 31337`])
		expect(await fileProblems(SPEC.name, await canonicalText(recording(1n)), [SPEC])).toContain(
			`${SPEC.name} is not of the local chain 31337`,
		)
	})

	it("replays a settle recording through checkSettle: its verdict and rule must be the policy's", async () => {
		const good = await settleRequest()
		const settle = (request: SettleRequestV2, verdict: { expect: "accepted" } | { expect: "refused"; rule: SettleRefusal }) =>
			({ name: "s2-replayed", method: "cosignSettle", ...verdict, request }) as Recording
		const elsewhere = { ...good, anchor: { ...good.anchor, siblingPath: bump(good.anchor.siblingPath) } }
		expect(await replayProblems(settle(good, { expect: "accepted" }))).toEqual([])
		expect(await replayProblems(settle(elsewhere, { expect: "refused", rule: "S2_ANCHOR" }))).toEqual([])
		expect(await replayProblems(settle(good, { expect: "refused", rule: "S2_ANCHOR" }))).toEqual([
			"s2-replayed expects S2_ANCHOR, checkSettle accepted it",
		])
		expect(await replayProblems(settle(elsewhere, { expect: "accepted" }))).toEqual([
			"s2-replayed expects acceptance, checkSettle refused it with S2_ANCHOR",
		])
		expect(await replayProblems(settle(elsewhere, { expect: "refused", rule: "S2_NULLIFIERS" }))).toEqual([
			"s2-replayed expects S2_NULLIFIERS, checkSettle refused it with S2_ANCHOR",
		])
	})

	it("replays a validity recording through checkValidity: its verdict and rule must be the policy's", async () => {
		const good = await validityRequest()
		const validity = (request: ValidityRequestV1, verdict: { expect: "accepted" } | { expect: "refused"; rule: ValidityRefusal }) =>
			({ name: "s1-replayed", method: "signValidity", ...verdict, request }) as Recording
		const misfit: ValidityRequestV1 = { ...good, kind: "claims" }
		expect(await replayProblems(validity(good, { expect: "accepted" }))).toEqual([])
		expect(await replayProblems(validity(misfit, { expect: "refused", rule: "S1_KIND_PARTS" }))).toEqual([])
		expect(await replayProblems(validity(good, { expect: "refused", rule: "S1_KIND_PARTS" }))).toEqual([
			"s1-replayed expects S1_KIND_PARTS, checkValidity accepted it",
		])
		expect(await replayProblems(validity(misfit, { expect: "accepted" }))).toEqual([
			"s1-replayed expects acceptance, checkValidity refused it with S1_KIND_PARTS",
		])
		expect(await replayProblems(validity(misfit, { expect: "refused", rule: "S1_BINDER" }))).toEqual([
			"s1-replayed expects S1_BINDER, checkValidity refused it with S1_KIND_PARTS",
		])
	})

	it("finds no problem in a validity recording of a fixture account's spend, and counts a foreign spend key", async () => {
		const spec: RecordingSpec = { name: "s1-ragequit", method: "signValidity", expect: "accepted", scenario: ANY }
		const request = await validityRequest()
		const text = await canonicalText({ ...spec, request })
		expect(await fileProblems(spec.name, text, [spec])).toEqual([])
		const foreign = request.spends.map((s) => ({ ...s, binder: { ...s.binder, nhkM: GrumpkinScalar.random() } }))
		const problems = await fileProblems(spec.name, await canonicalText({ ...spec, request: { ...request, spends: foreign } }), [spec])
		expect(problems).toContain("s1-ragequit carries 1 spend key(s) of no fixture account")
	})

	it("parses a settle recording back to itself, and finds no problem in one whose hints fold to its root", async () => {
		const recording = { name: SPEC.name, method: "cosignSettle", expect: "accepted", request: await settleRequest() }
		const text = await canonicalText(recording)
		expect(await canonicalText(JSON.parse(text))).toBe(text)
		expect(await fileProblems(SPEC.name, text, [SPEC])).toEqual([])
	})

	it("names the one hint each mutation breaks", async () => {
		const good = await settleRequest()
		const cases: [string, (r: SettleRequestV2) => SettleRequestV2][] = [
			["tx has no message at indexInTx", (r) => ({ ...r, indexInTx: 2 })],
			[
				"tx is not in archiveRoot",
				(r) => ({
					...r,
					tx: {
						...r.tx,
						archiveMembershipWitness: new MembershipWitness(
							ARCHIVE_HEIGHT,
							3n,
							bump(r.tx.archiveMembershipWitness.siblingPath),
						),
					},
				}),
			],
			["anchor is not in archiveRoot", (r) => ({ ...r, anchor: { ...r.anchor, siblingPath: bump(r.anchor.siblingPath) } })],
			[
				"reg.archive is not in archiveRoot",
				(r) => ({ ...r, reg: { ...r.reg, archive: { ...r.reg.archive, siblingPath: bump(r.reg.archive.siblingPath) } } }),
			],
		]
		for (const [problem, mutate] of cases) expect(await settleHintProblems(mutate(good))).toEqual([problem])
		expect(await settleHintProblems({ ...good, archiveRoot: `0x${"ff".repeat(32)}` })).toEqual(["archiveRoot is not a field element"])
	})

	it("lets a refused recording break only the hint its rule refuses it for", async () => {
		const good = await settleRequest()
		const problems = async (rule: SettleRefusal, request: SettleRequestV2) => {
			const name = "s2-refused"
			const text = await canonicalText({ name, method: "cosignSettle", expect: "refused", rule, request })
			return fileProblems(name, text, [{ name, method: "cosignSettle", expect: "refused", rule, scenario: ANY }])
		}
		const elsewhere = { ...good, anchor: { ...good.anchor, siblingPath: bump(good.anchor.siblingPath) } }
		expect(await problems("S2_ANCHOR", elsewhere)).toEqual([])
		expect(await problems("S2_S1_MISSING", elsewhere)).toEqual([
			"s2-refused: anchor is not in archiveRoot",
			"s2-refused expects S2_S1_MISSING, checkSettle refused it with S2_ANCHOR",
		])
		const outside = {
			...good,
			tx: {
				...good.tx,
				archiveMembershipWitness: new MembershipWitness(ARCHIVE_HEIGHT, 3n, bump(good.tx.archiveMembershipWitness.siblingPath)),
			},
		}
		expect(await problems("S2_TX_NOT_IN_ARCHIVE", outside)).toEqual([])
		expect(await problems("S2_TX_NOT_IN_ARCHIVE", { ...outside, indexInTx: 2 })).toEqual(["s2-refused: tx has no message at indexInTx"])
		expect(await problems("S2_NO_MESSAGE", { ...good, indexInTx: 2 })).toEqual([])
		const unregistered = {
			...good,
			reg: { ...good.reg, archive: { ...good.reg.archive, siblingPath: bump(good.reg.archive.siblingPath) } },
		}
		expect(await problems("S2_SIGNER_UNREGISTERED", unregistered)).toEqual([])
	})

	it("refuses a file that is not its recording's canonical form, names another recording, or breaks its spec", async () => {
		const recording = { name: SPEC.name, method: "cosignSettle", expect: "accepted", request: await settleRequest() }
		const text = await canonicalText(recording)
		const extra = text.replace('"expect": "accepted",', '"expect": "accepted",\n  "note": "rides along",')
		expect(extra).not.toBe(text)
		expect(await fileProblems(SPEC.name, extra, [SPEC])).toEqual([`${SPEC.name} is not the canonical form of its recording`])
		expect(await fileProblems("s2-ragequit", text, [SPEC])).toEqual(["s2-ragequit names another recording"])
		const refused = await canonicalText({ ...JSON.parse(text), expect: "refused", rule: "S2_S1_MISSING" })
		const breaks = [`${SPEC.name} does not match its spec's method or verdict`]
		const accepted = `${SPEC.name} expects S2_S1_MISSING, checkSettle accepted it`
		expect(await fileProblems(SPEC.name, refused, [SPEC])).toEqual([...breaks, accepted])
		expect(await fileProblems(SPEC.name, refused, [{ ...SPEC, expect: "refused", rule: "S2_NULLIFIERS" }])).toEqual([
			...breaks,
			accepted,
		])
		expect(await fileProblems(SPEC.name, text, [{ ...SPEC, method: "signValidity" }])).toEqual(breaks)
		expect(await fileProblems(SPEC.name, "{}", [SPEC])).toEqual([`${SPEC.name} does not parse as a recording`])
	})

	it("refuses a list with an unknown name, a recorded name still pending, or a recording neither recorded nor pending", () => {
		const specs = RECORDINGS.slice(0, 2)
		const [a, b] = specs.map((s) => s.name) as [string, string]
		expect(listProblems([a], [b], specs)).toEqual([])
		expect(listProblems([a, "s9-extra"], [b], specs)).toEqual(["s9-extra is not a known recording"])
		expect(listProblems([a, b], [b], specs)).toEqual([`${b} is recorded but still pending`])
		expect(listProblems([a], [], specs)).toEqual([`${b} is missing and not pending`])
		expect(listProblems([a], [b, "s9-extra"], specs)).toEqual(["s9-extra is pending but not a known recording"])
		expect(listProblems([a], [b, b], specs)).toEqual([`${b} is pending twice`])
		expect(listProblems([a], [b], [...specs, specs[0]!])).toEqual([`${a} is listed twice`])
	})

	it("counts spend keys that are no fixture account's", () => {
		expect(foreignKeys(fixtureNhkMs())).toBe(0)
		expect(foreignKeys([...fixtureNhkMs().slice(0, 2), GrumpkinScalar.random()])).toBe(1)
	})

	it("bounds label paths at pp_hash's depth", () => {
		expect(LABEL_PATH_MAX_SIBLINGS).toBe(MAX_DEPTH)
	})
})
