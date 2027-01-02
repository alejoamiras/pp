import { aspLeaf, buildLeanImt, circomPoseidon2, registryRoot } from "@pp/bridge-spec"
import { beforeEach, describe, expect, it, vi } from "vitest"
import fixture from "../test/fixtures/mock-asp.json"
import { LabelPathCache } from "./cache"
import { parseAspSnapshotUnverified } from "./codec"
import { type AspSnapshot, labelState, pathFor, type RootRecord, SnapshotError } from "./snapshot"

const calls = vi.hoisted(() => ({ builds: 0, leafHashes: 0 }))
vi.mock("@pp/bridge-spec", async (importOriginal) => {
	const spec = await importOriginal<typeof import("@pp/bridge-spec")>()
	return {
		...spec,
		buildLeanImt: (...a: Parameters<typeof spec.buildLeanImt>) => {
			calls.builds++
			return spec.buildLeanImt(...a)
		},
		aspLeaf: (label: bigint) => {
			calls.leafHashes++
			return spec.aspLeaf(label)
		},
	}
})

const poolLeaves = fixture.leaves.map(BigInt)
const snap: AspSnapshot = { sequence: 7n, poolRoot: BigInt(fixture.root), poolLeaves }
const label = (i: number) => BigInt(fixture.labels[i] as string)
const T = 10_000n
const record = (over: Partial<RootRecord> = {}): RootRecord => ({
	sequence: 7n,
	poolRoot: snap.poolRoot,
	l1Block: 5n,
	rootTime: T,
	root: registryRoot(over.poolRoot ?? snap.poolRoot),
	priorRoot: 0n,
	poolSize: BigInt(poolLeaves.length),
	...over,
})
const cleared: RootRecord = { sequence: 8n, poolRoot: 0n, l1Block: 0n, rootTime: 0n, root: 0n, priorRoot: 0n, poolSize: 0n }
/** The wire form of any snapshot, verified or not, as a server sends it. */
const wire = (s: AspSnapshot) => ({ sequence: `${s.sequence}`, poolRoot: `${s.poolRoot}`, poolLeaves: s.poolLeaves.map(String) })
const reset = () => {
	calls.builds = 0
	calls.leafHashes = 0
}

beforeEach(reset)

describe("LabelPathCache", () => {
	it("builds a found label's tree once per root, also across a re-post", () => {
		const [p0, p5] = [pathFor(snap, label(0)), pathFor(snap, label(5))]
		const cache = new LabelPathCache()
		reset()
		expect(cache.check(record(), snap, label(0))).toEqual({ state: "ACTIVE", path: p0 })
		const beat = { ...snap, sequence: 8n }
		expect(cache.check(record({ sequence: 8n, rootTime: T + 300n }), beat, label(5))).toEqual({
			state: "ACTIVE",
			path: p5,
		})
		expect(cache.check(record(), snap, label(1)).state).toBe("ACTIVE")
		expect(calls.builds).toBe(1)
	})

	it("answers ABSENT only after the list builds to its root, building it once", () => {
		const cache = new LabelPathCache()
		expect(cache.check(record(), snap, 999n)).toEqual({ state: "ABSENT" })
		expect(cache.check(record(), { ...snap, sequence: 8n }, 998n)).toEqual({ state: "ABSENT" })
		const empty = { ...snap, sequence: 8n, poolRoot: 0n, poolLeaves: [] }
		expect(cache.check(cleared, empty, label(0))).toEqual({ state: "ABSENT" })
		expect(calls).toEqual({ builds: 1, leafHashes: 3 })
		const zeroRootWithLeaves = { ...empty, poolLeaves: [aspLeaf(label(0))] }
		expect(() => cache.check(cleared, zeroRootWithLeaves, 99n)).toThrow("SizeMismatch: poolLeaves")
		// A record no registry holds (a length under a zero root) still never answers from that list.
		expect(() => cache.check({ ...cleared, poolSize: 1n }, zeroRootWithLeaves, 99n)).toThrow("RootMismatch: poolRoot")
	})

	it("does not answer ABSENT from a list that does not build to the declared root, and keeps the verified tree", () => {
		const replaced = { ...snap, poolLeaves: poolLeaves.map((l, i) => (i === 3 ? aspLeaf(4242n) : l)) }
		const cache = new LabelPathCache()
		expect(cache.check(record(), snap, 999n)).toEqual({ state: "ABSENT" })
		expect(() => cache.check(record(), replaced, label(3))).toThrow("RootMismatch: poolRoot")
		expect(() => cache.check(record(), replaced, 999n)).toThrow("RootMismatch: poolRoot")
		expect(cache.check(record(), snap, label(3))).toEqual({ state: "ACTIVE", path: pathFor(snap, label(3)) })
		// The list for the first ABSENT, the replaced list twice, and `pathFor`'s own.
		expect(calls.builds).toBe(4)
	})

	it("compares the declared root with the record before any hash, whatever the record's age", () => {
		const cache = new LabelPathCache()
		expect(cache.check(record({ poolRoot: 1n }), snap, label(0))).toEqual({ state: "STALE_ROOT" })
		expect(() => cache.check({ ...record(), root: 1n }, snap, label(0))).toThrow("RootMismatch: root")
		expect(calls).toEqual({ builds: 0, leafHashes: 0 })
		expect(labelState(record({ rootTime: 0n }), snap, label(0))).toBe("ACTIVE")
		expect(cache.check(record({ rootTime: 0n }), snap, label(0)).state).toBe("ACTIVE")
	})

	it("refuses a same-length list that does not build to its root, and keeps nothing", () => {
		const forged = 4242n
		const liar = { ...snap, poolLeaves: [...poolLeaves.slice(0, -1), aspLeaf(forged)] }
		const cache = new LabelPathCache()
		reset()
		expect(() => cache.check(record(), liar, forged)).toThrow(SnapshotError)
		expect(() => cache.check(record(), liar, forged)).toThrow("RootMismatch: poolRoot")
		expect(cache.check(record(), snap, label(0)).state).toBe("ACTIVE")
		// The liar's list twice, then the honest list.
		expect(calls.builds).toBe(3)
	})

	it("refuses a list whose length is not the record's before any hash, collapsed or cut", () => {
		// Five leaves collapse to their level-one nodes, which keep the root and the promoted fifth leaf.
		const five = [1n, 2n, 3n, 4n, 5n].map(aspLeaf)
		const [a, b, c, d, e] = five as [bigint, bigint, bigint, bigint, bigint]
		const full = { ...snap, poolLeaves: five, poolRoot: buildLeanImt(five).root }
		const served = (leaves: bigint[]) => parseAspSnapshotUnverified(wire({ ...full, poolLeaves: leaves }))
		const r = record({ poolRoot: full.poolRoot, poolSize: 5n })
		let hashed = 0
		const cache = new LabelPathCache({ onProgress: () => hashed++ })
		reset()
		for (const leaves of [[full.poolRoot], [circomPoseidon2(a, b), circomPoseidon2(c, d), e], five.slice(0, 4)]) {
			expect(buildLeanImt(leaves).root === full.poolRoot).toBe(leaves.length < 4)
			reset()
			for (const l of [1n, 5n]) expect(() => cache.check(r, served(leaves), l)).toThrow("SizeMismatch: poolLeaves")
			expect(calls).toEqual({ builds: 0, leafHashes: 0 })
		}
		expect(() => labelState(record({ poolSize: 1n }), snap, label(0))).toThrow("SizeMismatch: poolLeaves")
		// Refused by its length alone: the list is not even read.
		const unread = Object.assign([...poolLeaves, 1n], {
			[Symbol.iterator]: (): never => {
				throw new Error("read")
			},
		})
		expect(() => cache.check(record(), { ...snap, poolLeaves: unread }, label(0))).toThrow("SizeMismatch: poolLeaves")
		expect(hashed).toBe(0)
		expect(cache.check(r, served(five), 1n)).toEqual({ state: "ACTIVE", path: pathFor(full, 1n) })
	})

	it("verifies the list before any label, so a check after hashes nothing, and refuses a list off its root", () => {
		const cache = new LabelPathCache()
		cache.verify(snap)
		expect(calls.builds).toBe(1)
		expect([cache.check(record(), snap, label(0)).state, cache.check(record(), snap, 999n).state]).toEqual(["ACTIVE", "ABSENT"])
		expect(calls.builds).toBe(1)
		const off = { ...snap, poolLeaves: [...poolLeaves.slice(1), aspLeaf(4242n)] }
		expect(() => new LabelPathCache().verify(off)).toThrow("RootMismatch: poolRoot")
	})

	it("answers from the list as it was when the check began, whatever `onProgress` does to the caller's", () => {
		const leaves = [...poolLeaves]
		const cache = new LabelPathCache({ onProgress: () => leaves.splice(0) })
		const l = label(1)
		expect(cache.check(record(), { ...snap, poolLeaves: leaves }, l)).toEqual({ state: "ACTIVE", path: pathFor(snap, l) })
	})

	it("keeps one tree, dropped once the record or a verified snapshot moves to a new root", () => {
		const cache = new LabelPathCache()
		expect(cache.check(record(), snap, label(0)).state).toBe("ACTIVE")
		const moved = { ...snap, sequence: 8n, poolLeaves: poolLeaves.slice(1), poolRoot: buildLeanImt(poolLeaves.slice(1)).root }
		const next = record({ sequence: 8n, poolRoot: moved.poolRoot, poolSize: BigInt(moved.poolLeaves.length) })
		const p5 = pathFor(moved, label(5))
		reset()
		expect(cache.check(next, moved, label(5))).toEqual({ state: "ACTIVE", path: p5 })
		expect(cache.check(next, moved, label(6)).state).toBe("ACTIVE")
		expect(calls.builds).toBe(1)
		expect(cache.check(record(), snap, label(0)).state).toBe("ACTIVE")
		expect(calls.builds).toBe(2)
		cache.verify(moved)
		expect(cache.check(next, moved, label(6)).state).toBe("ACTIVE")
		expect(calls.builds).toBe(3)
	})
})
