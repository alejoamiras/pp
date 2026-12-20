import { expect, test } from "bun:test"
import { liveRepo, reached, TEST } from "./import-graph"

/**
 * A testnet rehearsal writes chain state straight into its own anvil (`anvil_setStorageAt`), as the `tee` part does to
 * plant a registered co-signer, which no command that signs on Sepolia may ever do. Every such write lives under
 * `src/rehearse/`, and no command entry point reaches that directory.
 */
const REHEARSE = "packages/testnet/src/rehearse/"

test("no testnet command reaches the rehearsals, the only testnet code that writes chain state directly", () => {
	const live = liveRepo()
	expect([...reached(live, "packages/testnet/src/cli/")].filter((f) => f.startsWith(REHEARSE))).toEqual([])
	const writers = live.sources.filter(
		(f) => f.startsWith("packages/testnet/") && !TEST.test(f) && live.read(f).includes("anvil_setStorageAt"),
	)
	expect(writers.length).toBeGreaterThan(0)
	expect(writers.filter((f) => !f.startsWith(REHEARSE))).toEqual([])
})
