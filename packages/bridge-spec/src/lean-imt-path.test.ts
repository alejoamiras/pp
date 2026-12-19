import { describe, expect, it } from "vitest"
import { aspLeaf } from "./hash"
import { buildLeanImt } from "./lean-imt"
import { BN254_P } from "./fields"
import { assertLeanImtMemberOf } from "./lean-imt-path"
import { code } from "./test-support"

describe("assertLeanImtMemberOf, Noir's assert_lean_imt_member_of", () => {
	const current = buildLeanImt([1n, 2n, 3n].map(aspLeaf))
	const prior = buildLeanImt([1n, 2n].map(aspLeaf))
	const leaf = aspLeaf(2n)

	it("returns the root the path proves: the current one, or a non-zero prior", () => {
		expect(assertLeanImtMemberOf(leaf, current.path(1), current.root, prior.root)).toBe(current.root)
		expect(assertLeanImtMemberOf(leaf, prior.path(1), current.root, prior.root)).toBe(prior.root)
		expect(assertLeanImtMemberOf(leaf, current.path(1), current.root, 0n)).toBe(current.root)
	})

	it("refuses a path that proves neither, a retired prior, and a zero root", () => {
		expect(code(() => assertLeanImtMemberOf(aspLeaf(9n), current.path(1), current.root, prior.root))).toBe("NotMember")
		expect(code(() => assertLeanImtMemberOf(leaf, prior.path(1), current.root, 0n))).toBe("NotMember")
		expect(code(() => assertLeanImtMemberOf(leaf, current.path(1), 0n, 0n))).toBe("ZeroRoot")
	})

	it("range-checks both roots, whichever the path proves", () => {
		expect(code(() => assertLeanImtMemberOf(leaf, current.path(1), BN254_P, prior.root))).toBe("FieldOutOfRange")
		expect(code(() => assertLeanImtMemberOf(leaf, current.path(1), current.root, BN254_P))).toBe("FieldOutOfRange")
	})
})
