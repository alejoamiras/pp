import { join } from "node:path"
import { expect, test } from "vitest"
import { loadTestnetServing } from "./testnet-serve"

const G2 = join(import.meta.dirname, "../../../packages/testnet/deployments/testnet-own-g2.json")

// The check imports the committed token artifact on first use, which vitest compiles on the fly:
// several seconds under load, growing with the artifact; the serve CLI loads the JSON natively.
test("serve refuses a file this checkout's classes did not make before it reads any build", { timeout: 60_000 }, async () => {
	await expect(loadTestnetServing(G2, join(import.meta.dirname, "absent-build"))).rejects.toThrow(
		/testnet-own-g2\.json expected\.tokenClassId 0x[0-9a-f]{64} is not this tree's LabelledToken class/,
	)
})
