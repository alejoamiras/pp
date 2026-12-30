import { aspLeaf, buildLeanImt, leanImtRoot } from "@pp/bridge-spec"
import { MAX_LEAVES, type RootRecord, serializeAspSnapshot } from "@pp/label-paths"
import { describe, expect, test } from "vitest"
import { served, TIP, TRUST } from "../../test-utils/asp-record"
import { withRoot } from "../../test-utils/record"
import type { RecordCheck } from "../ports"
import type { AspRecordTrust } from "../stack-types"
import { snapshotJobs } from "./snapshot-jobs"
import { type JobReply, type JobRequest, type Lists, listsKey } from "./snapshot-protocol"

const LISTED = [11n, 22n, 33n, 44n]
const poolLeaves = LISTED.map(aspLeaf)
const poolRoot = buildLeanImt(poolLeaves).root
const record: RootRecord = withRoot({ sequence: 7n, poolRoot, birthRoot: 0n, l1Block: 1n, rootTime: 1_000n, poolSize: 4n, birthSize: 0n })
const KEY = listsKey(record)
const text = (sequence = 7n) => serializeAspSnapshot({ sequence, poolRoot, birthRoot: 0n, poolLeaves, birthLeaves: [] })

function rig() {
	const replies: JobReply[] = []
	const jobs = snapshotJobs((r) => replies.push(r))
	const send = (req: JobRequest): JobReply[] => {
		replies.length = 0
		jobs.handle(req)
		return [...replies]
	}
	const load = (body = text(), lists: Lists = record) => send({ kind: "load", key: KEY, text: body, lists })
	const check = (label: bigint, at: RootRecord = record) => send({ kind: "check", key: listsKey(at), record: at, label })
	return { load, check, send }
}

const hashing = (replies: JobReply[]) => replies.filter((r) => r.kind === "progress")
/** Tree builds among `replies`: each build's first hash reports `hashed` 1. */
const builds = (replies: JobReply[]) => hashing(replies).filter((r) => r.kind === "progress" && r.hashed === 1).length
const outcome = (replies: JobReply[]) => replies.at(-1)

describe("the allow-list worker", () => {
	test.each([
		["declared roots", withRoot({ ...record, poolRoot: poolRoot + 1n })],
		["declared birth root", { ...record, birthRoot: 1n }],
		["pool list's length", { ...record, poolSize: 5n }],
		["birth list's length", { ...record, birthSize: 1n }],
	])("refuses a list whose %s are not the record's before hashing anything", (_, lists) => {
		const w = rig()
		expect(w.load(text(), lists)).toEqual([{ kind: "failed", failure: "MISMATCH" }])
		expect(w.check(11n)).toEqual([{ kind: "failed", failure: "NOT_LOADED" }])
	})

	test.each([
		["pool", { poolSize: 5n }],
		["birth", { birthSize: 1n }],
	])("answers no check for a record with the held roots but another %s length: that is another list", (_, length) => {
		const w = rig()
		expect(outcome(w.load())).toEqual({ kind: "loaded" })
		expect(w.check(11n, { ...record, sequence: 8n, ...length })).toEqual([{ kind: "failed", failure: "NOT_LOADED" }])
		expect(outcome(w.check(11n))).toMatchObject({ kind: "checked", result: { state: "ACTIVE" } })
	})

	test("builds each list's tree once, when it loads, and answers every label from it, an absent one too", () => {
		const w = rig()
		const loaded = w.load()
		expect([builds(loaded), outcome(loaded)]).toEqual([1, { kind: "loaded" }])
		const absent = w.check(99n)
		expect(hashing(absent)).toEqual([])
		expect(outcome(absent)).toEqual({ kind: "checked", result: { state: "ABSENT" } })
		const first = w.check(11n)
		expect(hashing(first)).toEqual([])
		const found = outcome(first)
		if (found?.kind !== "checked" || found.result.state !== "ACTIVE") throw new Error(`not active: ${JSON.stringify(found, String)}`)
		expect(leanImtRoot(aspLeaf(11n), found.result.path)).toBe(record.root)
		expect(hashing(w.check(22n))).toEqual([])
		// The same roots under a new sequence carry the same list: its kept tree answers.
		expect(w.load(text(8n))).toEqual([{ kind: "loaded" }])
		const again = w.check(33n)
		expect(hashing(again)).toEqual([])
		expect(outcome(again)).toMatchObject({ kind: "checked", result: { state: "ACTIVE" } })
	})

	test.each(["pool", "birth"] as const)(
		"refuses a snapshot whose %s list does not rebuild to its root when it loads, whichever list a label is in",
		(bad) => {
			const born = [55n, 66n].map(aspLeaf).sort((a, b) => (a < b ? -1 : 1))
			const both = withRoot({ ...record, birthRoot: buildLeanImt(born).root, birthSize: 2n })
			const forgedLeaves = (honest: bigint[], extra: bigint) => [...honest.slice(1), aspLeaf(extra)].sort((a, b) => (a < b ? -1 : 1))
			// Written by hand: the codec refuses to serialize a list that does not rebuild to its root.
			const body = JSON.stringify({
				sequence: "7",
				poolRoot: String(both.poolRoot),
				birthRoot: String(both.birthRoot),
				poolLeaves: (bad === "pool" ? forgedLeaves(poolLeaves, 77n) : poolLeaves).map(String),
				birthLeaves: (bad === "birth" ? forgedLeaves(born, 88n) : born).map(String),
			})
			const replies: JobReply[] = []
			const jobs = snapshotJobs((r) => replies.push(r))
			const send = (req: JobRequest) => {
				replies.length = 0
				jobs.handle(req)
				return outcome(replies)
			}
			const key = listsKey(both)
			const loaded = send({ kind: "load", key, text: body, lists: both })
			const checks = [22n, 66n, 99n].map((label) => send({ kind: "check", key, record: both, label }))
			expect([loaded, ...checks]).toEqual([
				{ kind: "failed", failure: "MISMATCH" },
				...checks.map(() => ({ kind: "failed", failure: "NOT_LOADED" })),
			])
		},
	)

	test("a reload the record refuses drops the list held before it, so no check answers from that one", () => {
		const w = rig()
		expect(outcome(w.load())).toEqual({ kind: "loaded" })
		expect(w.load(text(), { ...record, poolSize: 5n })).toEqual([{ kind: "failed", failure: "MISMATCH" }])
		expect(w.check(11n)).toEqual([{ kind: "failed", failure: "NOT_LOADED" }])
	})

	test("a private send's record check keeps the list held, whatever it answers, and says when it could not run", () => {
		const w = rig()
		expect(outcome(w.load())).toEqual({ kind: "loaded" })
		const check: RecordCheck = { text: served(), trust: TRUST, tipSec: TIP, labels: [2n] }
		const checked = { liveness: expect.anything(), paths: expect.any(Map) }
		expect(w.send({ kind: "record", check })).toEqual([{ kind: "recordChecked", result: { ok: true, checked } }])
		const broken = { ...check, trust: null as unknown as AspRecordTrust }
		expect(w.send({ kind: "record", check: broken })).toEqual([{ kind: "recordChecked", result: { ok: false, refusal: "unchecked" } }])
		expect(outcome(w.check(11n))).toMatchObject({ kind: "checked", result: { state: "ACTIVE" } })
	})

	test("reports a new list's build from its start when it loads, after another list's build ended", () => {
		const listOf = (labels: bigint[]) => {
			const leaves = labels.map(aspLeaf)
			const r = withRoot({ ...record, poolRoot: buildLeanImt(leaves).root, poolSize: BigInt(leaves.length) })
			return {
				r,
				body: serializeAspSnapshot({ sequence: 7n, poolRoot: r.poolRoot, birthRoot: 0n, poolLeaves: leaves, birthLeaves: [] }),
			}
		}
		const replies: JobReply[] = []
		const jobs = snapshotJobs((r) => replies.push(r))
		for (const { r, body } of [listOf([11n, 22n]), listOf([33n, 44n])]) {
			replies.length = 0
			jobs.handle({ kind: "load", key: listsKey(r), text: body, lists: r })
			expect([builds(replies), outcome(replies)]).toEqual([1, { kind: "loaded" }])
		}
	})

	test("reports a large tree's build once per percent at most, and throws a failure that is no list's", () => {
		const leaves = Array.from({ length: 300 }, (_, i) => aspLeaf(BigInt(i + 1)))
		const wide: RootRecord = withRoot({ ...record, poolRoot: buildLeanImt(leaves).root, poolSize: 300n })
		const body = serializeAspSnapshot({ sequence: 7n, poolRoot: wide.poolRoot, birthRoot: 0n, poolLeaves: leaves, birthLeaves: [] })
		const replies: JobReply[] = []
		const jobs = snapshotJobs((r) => replies.push(r))
		jobs.handle({ kind: "load", key: listsKey(wide), text: body, lists: wide })
		jobs.handle({ kind: "check", key: listsKey(wide), record: wide, label: 5n })
		const steps = hashing(replies).length
		expect([steps > 1, steps <= 101, outcome(replies)?.kind]).toEqual([true, true, "checked"])
		expect(() => jobs.handle({ kind: "load", key: KEY, text: text(), lists: null as unknown as Lists })).toThrow(TypeError)
	})

	test("calls a list longer than any tree oversized, and one it cannot read a mismatch", () => {
		const w = rig()
		const long = JSON.stringify({
			sequence: "7",
			poolRoot: String(poolRoot),
			birthRoot: "0",
			poolLeaves: Array(MAX_LEAVES + 1).fill("1"),
			birthLeaves: [],
		})
		expect(w.load(long)).toEqual([{ kind: "failed", failure: "OVERSIZED" }])
		for (const body of ["not json", "{}", text().replace(`"${poolLeaves[0]}"`, '"0x1"')])
			expect(w.load(body)).toEqual([{ kind: "failed", failure: "MISMATCH" }])
	})
})
