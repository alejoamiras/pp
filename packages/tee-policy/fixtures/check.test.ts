import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { ARCHIVE_HEIGHT } from "@aztec-labs/constants"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { GrumpkinScalar } from "@aztec-labs/foundation/curves/grumpkin"
import { MembershipWitness } from "@aztec-labs/foundation/trees"
import { MAX_DEPTH } from "@pp/bridge-spec"
import { describe, expect, it } from "vitest"
import type { SettleRequestV2 } from "../src/policy-signer"
import type { SettleRefusal } from "../src/refusals"
import { LABEL_PATH_MAX_SIBLINGS } from "../src/requests"
import { fixtureNhkMs } from "./accounts"
import { canonicalText, fileProblems, foreignKeys, listProblems, settleHintProblems } from "./check"
import { PENDING } from "./pending"
import { RECORDINGS, type RecordingSpec } from "./schema"
import { SYNTHETIC_CORE, settleWorld } from "./synthetic"

const DIR = import.meta.dirname

/** A settle request whose every part folds to its root, from the shared synthetic world. */
const settleRequest = async (): Promise<SettleRequestV2> => (await settleWorld(SYNTHETIC_CORE)).request

/** `path` with its first sibling changed, so it folds to another root. */
const bump = (path: readonly Fr[]) => [path[0]!.add(Fr.ONE), ...path.slice(1)] as never

const SPEC: RecordingSpec = { name: "s2-exit-private", method: "cosignSettle", expect: "accepted" }

describe("fixtures:check", () => {
	it("passes the committed fixtures: each file checks, and the list names every recording", async () => {
		const names = readdirSync(DIR).filter((f) => f.endsWith(".json"))
		const problems = await Promise.all(names.map((f) => fileProblems(f.slice(0, -5), readFileSync(join(DIR, f), "utf8"), RECORDINGS)))
		const listed = listProblems(
			names.map((f) => f.slice(0, -5)),
			PENDING,
			RECORDINGS,
		)
		expect([...problems.flat(), ...listed]).toEqual([])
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
			return fileProblems(name, text, [{ name, method: "cosignSettle", expect: "refused", rule }])
		}
		const elsewhere = { ...good, anchor: { ...good.anchor, siblingPath: bump(good.anchor.siblingPath) } }
		expect(await problems("S2_ANCHOR", elsewhere)).toEqual([])
		expect(await problems("S2_S1_MISSING", elsewhere)).toEqual(["s2-refused: anchor is not in archiveRoot"])
		const outside = {
			...good,
			tx: {
				...good.tx,
				archiveMembershipWitness: new MembershipWitness(ARCHIVE_HEIGHT, 3n, bump(good.tx.archiveMembershipWitness.siblingPath)),
			},
		}
		expect(await problems("S2_TX_NOT_IN_ARCHIVE", outside)).toEqual([])
		expect(await problems("S2_TX_NOT_IN_ARCHIVE", { ...outside, indexInTx: 2 })).toEqual(["s2-refused: tx has no message at indexInTx"])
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
		expect(await fileProblems(SPEC.name, refused, [SPEC])).toEqual(breaks)
		expect(await fileProblems(SPEC.name, refused, [{ ...SPEC, expect: "refused", rule: "S2_NULLIFIERS" }])).toEqual(breaks)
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
