import { describe, expect, test } from "bun:test"
import { ratchetAgainstBase } from "../complexity-baseline/ratchet"
import type { BaselineManifest, ManifestEntry } from "../complexity-baseline/scan"

const entry: ManifestEntry = {
	file: "packages/x/src/a.ts",
	rule: "noExcessiveCognitiveComplexity",
	anchor: "export function settle(a: number) {",
	accepted: 18,
	sentence: "one switch over the wire tags",
}
const manifest = (accepted: ManifestEntry[], biomeVersion = "2.5.13"): BaselineManifest => ({
	biomeVersion,
	rules: { noExcessiveCognitiveComplexity: {}, noExcessiveLinesPerFunction: {} },
	accepted,
})

describe("complexity-baseline ratchet against the base branch", () => {
	test("a hand-written acceptance and a raised stamp fail; a removal and a lowered stamp pass", () => {
		expect(ratchetAgainstBase(manifest([]), manifest([entry]), false)).toEqual([
			`+ noExcessiveCognitiveComplexity packages/x/src/a.ts — ${entry.anchor} (accepted at 18)`,
		])
		expect(ratchetAgainstBase(manifest([entry]), manifest([{ ...entry, accepted: 19 }]), false)).toHaveLength(1)
		expect(ratchetAgainstBase(manifest([entry]), manifest([]), false)).toEqual([])
		expect(ratchetAgainstBase(manifest([entry]), manifest([{ ...entry, accepted: 17 }]), false)).toEqual([])
	})

	test("a move needs the label; only an upgrade between exact versions may grow the set; a base without entries fails", () => {
		const moved = manifest([{ ...entry, file: "packages/x/src/b.ts" }])
		expect(ratchetAgainstBase(manifest([entry]), moved, false)[0]).toContain("baseline:move-approved")
		expect(ratchetAgainstBase(manifest([entry]), moved, true)).toEqual([])
		expect(ratchetAgainstBase(manifest([]), manifest([entry], "2.6.0"), false)).toEqual([])
		expect(ratchetAgainstBase(manifest([]), manifest([entry], "=2.5.13"), false)).toHaveLength(1)
		expect(ratchetAgainstBase(manifest([]), manifest([entry], "^2.6.0"), false)).toHaveLength(1)
		expect(ratchetAgainstBase(manifest([]), manifest([entry], "2.5.12"), false)).toHaveLength(1)
		expect(ratchetAgainstBase(manifest([entry]), manifest(moved.accepted, "2.6.0"), false)).toHaveLength(1)
		const countsOnly = { ...manifest([]), accepted: undefined } as unknown as BaselineManifest
		expect(ratchetAgainstBase(countsOnly, manifest([]), false)).toHaveLength(1)
	})
})
