import { aspLeaf, assertLeanImtMember, BN254_P, buildLeanImt, combineRoots } from "@pp/bridge-spec"
import { describe, expect, it } from "vitest"
import fixture from "../test/fixtures/mock-asp.json"
import { parseAspSnapshot, parseAspSnapshotUnverified, serializeAspSnapshot } from "./codec"
import {
	type AspSnapshot,
	labelState,
	lookupPath,
	MAX_LEAVES,
	pathFor,
	provesAgainst,
	type RootRecord,
	SnapshotError,
	verifiedTree,
	verifySnapshot,
} from "./snapshot"

const poolLeaves = fixture.leaves.map(BigInt)
const birthLabels = [11n, 22n, 33n, 44n, 55n]
const birthLeaves = birthLabels.map(aspLeaf).sort((a, b) => (a < b ? -1 : 1))
const snap: AspSnapshot = {
	sequence: 7n,
	poolRoot: BigInt(fixture.root),
	birthRoot: buildLeanImt(birthLeaves).root,
	poolLeaves,
	birthLeaves,
}
const label = (i: number) => BigInt(fixture.labels[i] as string)
const ROOT = combineRoots(snap.poolRoot, snap.birthRoot)

describe("snapshots", () => {
	it("reproduce the mock ASP's own leaves and root", () => {
		const live = fixture.labels.filter((l) => !fixture.revoked.includes(l) || l === fixture.reapproved)
		const order = [...live.filter((l) => l !== fixture.reapproved), fixture.reapproved]
		expect(order.map((l) => aspLeaf(BigInt(l)))).toEqual(poolLeaves)
		expect(() => verifySnapshot(snap)).not.toThrow()
	})

	it("give a path the circuit's membership check accepts against the root over both lists, from either list", () => {
		for (const l of [label(0), birthLabels[2] as bigint]) {
			const path = pathFor(snap, l)
			expect(path).not.toBeNull()
			expect(() => assertLeanImtMember(aspLeaf(l), path!, ROOT)).not.toThrow()
		}
		expect(pathFor(snap, 999n)).toBeNull()
		// In both lists, the birth list answers: its side bit is the path's top bit.
		const both = { ...snap, birthLeaves: [...birthLeaves, aspLeaf(label(0))].sort((a, b) => (a < b ? -1 : 1)) }
		const top = pathFor({ ...both, birthRoot: buildLeanImt(both.birthLeaves).root }, label(0))!
		expect(top.index >> (top.depth - 1)).toBe(1)
	})

	it("check every list against its root before any answer, whichever list holds the label", () => {
		const cut = { ...snap, poolLeaves: poolLeaves.slice(1) }
		expect(() => pathFor(cut, birthLabels[2] as bigint)).toThrow("RootMismatch: poolRoot")
		expect(() => pathFor(cut, 999n)).toThrow("RootMismatch: poolRoot")
		expect(() => pathFor({ ...snap, birthLeaves: birthLeaves.slice(1) }, 999n)).toThrow("RootMismatch: birthRoot")
	})

	it("ask for both lists' trees before looking a label up, whichever list holds it", () => {
		for (const l of [label(0), birthLabels[0] as bigint, 999n]) {
			const asked: string[] = []
			lookupPath(snap, l, (t) => {
				asked.push(t.field)
				return verifiedTree(t)
			})
			expect([l, asked]).toEqual([l, ["birthRoot", "poolRoot"]])
		}
	})

	it("find a label by value after a revocation shifted its index", () => {
		const after = label(5)
		expect(poolLeaves.indexOf(aspLeaf(after))).toBe(4)
		const path = pathFor(snap, after)!
		expect(path.index).toBe(4)
		expect(() => assertLeanImtMember(aspLeaf(after), path, ROOT)).not.toThrow()
		expect(pathFor(snap, label(4))).toBeNull()
	})

	it("answer labelState like check_label, with no time bound", () => {
		const r: RootRecord = {
			sequence: 7n,
			poolRoot: snap.poolRoot,
			birthRoot: snap.birthRoot,
			l1Block: 5n,
			rootTime: 10_000n,
			root: ROOT,
			priorRoot: 0n,
			poolSize: BigInt(snap.poolLeaves.length),
			birthSize: BigInt(snap.birthLeaves.length),
		}
		expect(labelState(r, snap, label(0))).toBe("ACTIVE")
		expect(labelState(r, snap, birthLabels[1] as bigint)).toBe("ACTIVE")
		expect(labelState({ ...r, poolRoot: 1n, root: combineRoots(1n, r.birthRoot) }, snap, label(0))).toBe("STALE_ROOT")
		// A root that is not its lists' root reads nothing: the path would prove against another one.
		for (const root of [r.root + 1n, 0n]) expect(() => labelState({ ...r, root }, snap, label(0))).toThrow("RootMismatch: root")
		// A reset clears both lists and the prior: one that keeps either is no record the registry holds.
		expect(() => labelState({ ...r, poolRoot: 0n, root: 0n }, snap, label(0))).toThrow("RootMismatch: birthRoot")
		const reset = { ...r, poolRoot: 0n, birthRoot: 0n, root: 0n }
		expect(() => labelState({ ...reset, priorRoot: ROOT }, snap, label(0))).toThrow("RootMismatch: priorRoot")
		expect(labelState(r, snap, label(4))).toBe("ABSENT")
		const noBirths = { ...snap, birthLeaves: [], birthRoot: 0n }
		const noBirthsRecord = { ...r, birthRoot: 0n, birthSize: 0n, root: combineRoots(snap.poolRoot, 0n) }
		expect(labelState(noBirthsRecord, noBirths, birthLabels[0] as bigint)).toBe("ABSENT")
		expect(labelState(noBirthsRecord, noBirths, label(0))).toBe("ACTIVE")
	})

	it("prove against the record's root or its live prior, never 0", () => {
		const r = { root: ROOT, priorRoot: 5n }
		expect([ROOT, 5n, 6n, 0n].map((root) => provesAgainst(r, root))).toEqual([true, true, false, false])
		// A retired prior is 0, and 0 never proves even then.
		expect([ROOT, 5n, 0n].map((root) => provesAgainst({ ...r, priorRoot: 0n }, root))).toEqual([true, false, false])
		expect(provesAgainst({ root: 0n, priorRoot: 0n }, 0n)).toBe(false)
		expect(provesAgainst({ root: 0n, priorRoot: 5n }, 5n)).toBe(false)
	})

	it("round-trip on the wire and refuse every malformed shape", () => {
		const wire = JSON.parse(serializeAspSnapshot(snap))
		expect(parseAspSnapshot(wire)).toEqual(snap)
		const cases: [string, (w: Record<string, unknown>) => unknown, string][] = [
			["wrong pool root", (w) => ({ ...w, poolRoot: "1" }), "RootMismatch"],
			["wrong birth root", (w) => ({ ...w, birthRoot: "1" }), "RootMismatch"],
			["unsorted birth leaves", (w) => ({ ...w, birthLeaves: [...(w.birthLeaves as string[])].reverse() }), "UnsortedBirthLeaves"],
			["duplicated birth leaf", (w) => ({ ...w, birthLeaves: Array(2).fill((w.birthLeaves as string[])[0]) }), "UnsortedBirthLeaves"],
			["leaves under root 0", (w) => ({ ...w, poolRoot: "0" }), "RootMismatch"],
			["zero leaf", (w) => ({ ...w, poolLeaves: ["0"] }), "OutOfRange"],
			["leaf ≥ p", (w) => ({ ...w, poolLeaves: [BN254_P.toString()] }), "OutOfRange"],
			["too many leaves", (w) => ({ ...w, poolLeaves: Array(MAX_LEAVES + 1).fill("1") }), "TooManyLeaves"],
			// Counted before any is read, so an oversized list never reaches BigInt.
			["too many unreadable leaves", (w) => ({ ...w, poolLeaves: Array(MAX_LEAVES + 1).fill("x") }), "TooManyLeaves"],
			["sequence 0", (w) => ({ ...w, sequence: "0" }), "OutOfRange"],
			["unknown key", (w) => ({ ...w, cid: "x" }), "Malformed"],
			["missing key", ({ birthLeaves: _, ...w }) => w, "Malformed"],
			["hex number", (w) => ({ ...w, sequence: "0x7" }), "Malformed"],
			["leading zero", (w) => ({ ...w, sequence: "07" }), "Malformed"],
			["JSON number", (w) => ({ ...w, sequence: 7 }), "Malformed"],
			["not an object", () => [], "Malformed"],
		]
		const errorOf = (f: () => unknown) => {
			try {
				f()
			} catch (e) {
				return e
			}
		}
		expect(parseAspSnapshotUnverified(wire)).toEqual(snap)
		for (const [name, mutate, code] of cases) {
			const err = errorOf(() => parseAspSnapshot(mutate(wire)))
			expect(err, name).toBeInstanceOf(SnapshotError)
			expect((err as SnapshotError).code, name).toBe(code)
			const shallow = errorOf(() => parseAspSnapshotUnverified(mutate(wire)))
			expect((shallow as SnapshotError | undefined)?.code, name).toBe(code === "RootMismatch" ? undefined : code)
		}
		expect(parseAspSnapshotUnverified({ ...wire, poolLeaves: Array(MAX_LEAVES).fill("1") }).poolLeaves).toHaveLength(MAX_LEAVES)
		expect(() => serializeAspSnapshot({ ...snap, poolRoot: 1n })).toThrow(expect.objectContaining({ code: "RootMismatch" }))
	})
})
