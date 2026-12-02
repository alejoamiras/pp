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
})
