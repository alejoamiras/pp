import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterAll, expect, test } from "vitest"
import { scratchDir } from "./proc"
import { loadTestnetServing } from "./testnet-serve"

const OWN = join(import.meta.dirname, "../../../packages/testnet/fixtures/testnet-own.template.json")
const dir = scratchDir("testnet-serve")
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** The own template, generation 1's classes in today's form, without the cap it records, so only the class check refuses it. */
function uncapped(): string {
	const { expected, ...rest } = JSON.parse(readFileSync(OWN, "utf8"))
	const { lifetimeCap: _, ...kept } = expected
	const path = join(dir, "testnet-own-uncapped.json")
	writeFileSync(path, JSON.stringify({ ...rest, expected: kept }))
	return path
}

// The check imports the committed token artifact on first use, which vitest compiles on the fly:
// several seconds under load, growing with the artifact; the serve CLI loads the JSON natively.
test("serve refuses a file this checkout's classes did not make before it reads any build", { timeout: 60_000 }, async () => {
	await expect(loadTestnetServing(uncapped(), join(import.meta.dirname, "absent-build"))).rejects.toThrow(
		/testnet-own-uncapped\.json expected\.tokenClassId 0x[0-9a-f]{64} is not this tree's LabelledToken class/,
	)
})
