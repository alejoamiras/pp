import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterAll, describe, expect, test } from "vitest"
import { scratchDir } from "./proc"
import { FIXTURES, fixtureDrift, rewriteFixture } from "./testnet-fixtures"

const dir = scratchDir("testnet-fixtures")
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe("the testnet fixtures", () => {
	test.each(FIXTURES)("%s carries this tree's token class, hub and token", async (file) => {
		expect(await fixtureDrift(file), "run `bun apps/web/scripts/testnet-fixtures.ts` to rewrite them").toEqual([])
	})

	test("a rewrite changes those three values and no other line", async () => {
		const committed = readFileSync(FIXTURES[0] as string, "utf8")
		const stale = committed
			.replace(/("tokenClassId": ")0x[0-9a-f]{64}/, `$10x${"0e".repeat(32)}`)
			.replace(/("hub": ")0x[0-9a-f]{64}/, `$10x${"2".repeat(64)}`)
			.replace(/("token": ")0x[0-9a-f]{64}/, `$10x${"3".repeat(64)}`)
		const file = join(dir, "stale.json")
		writeFileSync(file, stale)
		expect(await fixtureDrift(file)).toHaveLength(3)
		await rewriteFixture(file)
		expect(readFileSync(file, "utf8")).toBe(committed)
	})

	test("a rewrite that would leave a value the parser reads stale refuses and leaves the file as it was", async () => {
		const staleHub = `0x${"2".repeat(64)}`
		// A second `hub` spelled with another space: JSON reads the last key, the rewrite matches only the first.
		const twice = readFileSync(FIXTURES[0] as string, "utf8").replace(
			/"hub": "0x[0-9a-f]{64}",/,
			`"hub": "${staleHub}",\n\t\t"hub" : "${staleHub}",`,
		)
		const file = join(dir, "twice.json")
		writeFileSync(file, twice)
		await expect(rewriteFixture(file)).rejects.toThrow(/twice\.json: still drifts after the rewrite/)
		expect(readFileSync(file, "utf8")).toBe(twice)
	})
})
