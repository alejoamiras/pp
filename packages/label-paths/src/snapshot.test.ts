import { aspLeaf, assertLeanImtMember, BN254_P, registryRoot } from "@pp/bridge-spec"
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
const snap: AspSnapshot = { sequence: 7n, poolRoot: BigInt(fixture.root), poolLeaves }
const label = (i: number) => BigInt(fixture.labels[i] as string)
const ROOT = registryRoot(snap.poolRoot)

describe("snapshots", () => {
	it("reproduce the mock ASP's own leaves and root", () => {
		const live = fixture.labels.filter((l) => !fixture.revoked.includes(l) || l === fixture.reapproved)
		const order = [...live.filter((l) => l !== fixture.reapproved), fixture.reapproved]
		expect(order.map((l) => aspLeaf(BigInt(l)))).toEqual(poolLeaves)
		expect(() => verifySnapshot(snap)).not.toThrow()
	})

	it("give a path the circuit's membership check accepts against the registry root", () => {
		const path = pathFor(snap, label(0))!
		expect(() => assertLeanImtMember(aspLeaf(label(0)), path, ROOT)).not.toThrow()
		expect(pathFor(snap, 999n)).toBeNull()
	})

	it("put a label left of the pool root under a zero sibling, and the right side proves nothing", () => {
		const path = pathFor(snap, label(0))!
		const top = path.depth - 1
		expect([path.index >> top, path.siblings[top]]).toEqual([0, 0n])
		const right = { ...path, index: path.index | (1 << top) }
		expect(() => assertLeanImtMember(aspLeaf(label(0)), right, ROOT)).toThrow(expect.objectContaining({ code: "NotMember" }))
	})

	it("check the list against its root before any answer, and ask for its tree whatever the label", () => {
		const cut = { ...snap, poolLeaves: poolLeaves.slice(1) }
		for (const l of [label(1), 999n]) {
			expect(() => pathFor(cut, l)).toThrow("RootMismatch: poolRoot")
			let asked = 0
			lookupPath(snap, l, (t) => {
				asked++
				return verifiedTree(t)
			})
			expect([l, asked]).toEqual([l, 1])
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
			l1Block: 5n,
			rootTime: 10_000n,
			root: ROOT,
			priorRoot: 0n,
			poolSize: BigInt(snap.poolLeaves.length),
		}
		expect(labelState(r, snap, label(0))).toBe("ACTIVE")
		expect(labelState(r, snap, label(4))).toBe("ABSENT")
		expect(labelState({ ...r, poolRoot: 1n, root: registryRoot(1n) }, snap, label(0))).toBe("STALE_ROOT")
		// A root that is not its list's root reads nothing: the path would prove against another one.
		for (const root of [r.root + 1n, 0n]) expect(() => labelState({ ...r, root }, snap, label(0))).toThrow("RootMismatch: root")
		// A reset clears the root and the prior: one that keeps either is no record the registry holds.
		const reset = { ...r, poolRoot: 0n, root: 0n, poolSize: 0n }
		expect(() => labelState({ ...reset, root: ROOT }, snap, label(0))).toThrow("RootMismatch: root")
		expect(() => labelState({ ...reset, priorRoot: ROOT }, snap, label(0))).toThrow("RootMismatch: priorRoot")
		expect(labelState(reset, { ...snap, poolRoot: 0n, poolLeaves: [] }, label(0))).toBe("ABSENT")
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
		expect(Object.keys(wire).sort()).toEqual(["poolLeaves", "poolRoot", "sequence"])
		expect(parseAspSnapshot(wire)).toEqual(snap)
		const cases: [string, (w: Record<string, unknown>) => unknown, string][] = [
			["wrong pool root", (w) => ({ ...w, poolRoot: "1" }), "RootMismatch"],
			["leaves under root 0", (w) => ({ ...w, poolRoot: "0" }), "RootMismatch"],
			["zero leaf", (w) => ({ ...w, poolLeaves: ["0"] }), "OutOfRange"],
			["leaf ≥ p", (w) => ({ ...w, poolLeaves: [BN254_P.toString()] }), "OutOfRange"],
			["too many leaves", (w) => ({ ...w, poolLeaves: Array(MAX_LEAVES + 1).fill("1") }), "TooManyLeaves"],
			// Counted before any is read, so an oversized list never reaches BigInt.
			["too many unreadable leaves", (w) => ({ ...w, poolLeaves: Array(MAX_LEAVES + 1).fill("x") }), "TooManyLeaves"],
			["sequence 0", (w) => ({ ...w, sequence: "0" }), "OutOfRange"],
			["unknown key", (w) => ({ ...w, cid: "x" }), "Malformed"],
			["missing key", ({ poolLeaves: _, ...w }) => w, "Malformed"],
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
