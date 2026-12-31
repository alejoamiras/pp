import { readFileSync } from "node:fs"
import { describe, expect, test } from "vitest"
import { CHECKED_HUB } from "../data/adapters/checked-hub"
import { RECOVERY_PRECISE, recoveryPlain, recoveryPrecise } from "./copy"

describe("recovery copy", () => {
	test("the README carries the precise sentence verbatim", () => {
		expect(readFileSync(new URL("../../README.md", import.meta.url), "utf8")).toContain(RECOVERY_PRECISE)
	})

	// Fails if a page whose ragequit only a wallet that builds spend requests can make, from an account added to it for the
	// bridge, promises leaving from the account's keys without saying so; if a page whose ragequit needs neither says it
	// does; or if a page with no ragequit promises leaving at all.
	test.each([
		{ build: "exits", b: {}, leaves: true, needs: false },
		{ build: "a checked hub, with claims that publish no S1", b: { checkedHub: CHECKED_HUB }, leaves: true, needs: false },
		{
			build: "a checked hub, with claims that publish an S1",
			b: { checkedHub: CHECKED_HUB, claimS1: true as const },
			leaves: true,
			needs: true,
		},
		{ build: "no exit co-signer", b: { noExitCosigner: true as const }, leaves: false, needs: false },
	])("on a page with $build, each recovery sentence says what leaving takes", ({ b, leaves, needs }) => {
		for (const sentence of [recoveryPlain(b), recoveryPrecise(b)]) {
			expect(/ leave from /.test(sentence), sentence).toBe(leaves)
			expect(/a wallet that builds spend requests/.test(sentence), sentence).toBe(needs)
			expect(/added (to it )?for the bridge/.test(sentence), sentence).toBe(needs)
		}
	})
})
