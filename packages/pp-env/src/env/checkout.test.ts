import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { checkoutAt } from "./checkout.ts"

const parent = join(homedir(), ".cache/pp/pp-env")
mkdirSync(parent, { recursive: true })
const dir = mkdtempSync(join(parent, "checkout-test-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

test("a checkout link must name a fetch's src, the tree its verification reads", () => {
	const target = join(dir, "target")
	for (const sub of ["src", "other"]) mkdirSync(join(target, sub), { recursive: true })
	symlinkSync(join(target, "src"), join(dir, "good"))
	symlinkSync(join(target, "other"), join(dir, "sibling"))
	expect(checkoutAt(join(dir, "good")).target).toBe(target)
	expect(() => checkoutAt(join(dir, "sibling"))).toThrow(`resolves to ${join(target, "other")}, not a fetched checkout's src`)
})
