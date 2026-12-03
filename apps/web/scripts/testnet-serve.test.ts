import { join } from "node:path"
import { expect, test } from "vitest"
import { loadTestnetServing } from "./testnet-serve"

const G2 = join(import.meta.dirname, "../../../packages/testnet/deployments/testnet-own-g2.json")

test("serve refuses a file this checkout's classes did not make before it reads any build", async () => {
	await expect(loadTestnetServing(G2, join(import.meta.dirname, "absent-build"))).rejects.toThrow(
		/testnet-own-g2\.json expected\.tokenClassId 0x[0-9a-f]{64} is not this tree's LabelledToken class/,
	)
})
