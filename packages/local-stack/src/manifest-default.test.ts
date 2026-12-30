import { readFileSync } from "node:fs"
import { parseStackManifest, serializeStackManifest, settlesThroughPolicy } from "@pp/bridge-core"
import { localTeePin } from "@pp/bridge-core/local-tee"
import { LOCAL_ASP } from "@pp/bridge-core/sandbox"
import { expect, test } from "vitest"
import { ASP_RECORD_FILE } from "./asp-signing.ts"
import { buildManifest, type ManifestInputs } from "./manifest.ts"

const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as const
const word = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as const

/** A default boot's facts, its bridge block as the bridge step returns it: the opened block and the local enclave pin. */
const DEFAULT: ManifestInputs = {
	chainId: 31337,
	l1Rpc: "http://127.0.0.1:10285",
	aztecNode: "http://127.0.0.1:12024",
	pool: { poolVault: addr(1), entrypoint: addr(2), aspRegistry: addr(3), keystore: addr(4), deployBlock: 21n },
	asset: addr(5),
	aspUrl: "http://127.0.0.1:19001",
	bridge: {
		factory: addr(6),
		portal: addr(7),
		hub: word(8),
		token: word(9),
		registry: word(10),
		registryArgs: { admin: word(11), poster: word(12), birthIntake: word(13), ...LOCAL_ASP },
		deployBlock: 30n,
		decimals: 6,
		nameWord: word(14),
		symbolWord: word(15),
		...localTeePin(addr(16)),
	},
	bot: { url: "http://127.0.0.1:19002", poster: word(12), birthIntake: word(13), aspRecordFile: ASP_RECORD_FILE },
}

const FIXTURE = new URL("../test/fixtures/default-manifest.json", import.meta.url)

test("a default stack's manifest is byte for byte the committed one", () => {
	expect(serializeStackManifest(buildManifest(DEFAULT))).toBe(readFileSync(FIXTURE, "utf8"))
})

test("an experimental stack's manifest differs from it only by the bridge's signer", () => {
	const signer = { url: "http://127.0.0.1:19004" }
	const experimental = JSON.parse(serializeStackManifest(buildManifest({ ...DEFAULT, bridge: { ...DEFAULT.bridge!, signer } })))
	const { signer: named, ...bridge } = experimental.bridge
	expect(named).toEqual(signer)
	expect({ ...experimental, bridge }).toEqual(JSON.parse(readFileSync(FIXTURE, "utf8")))
})

test("only the experimental stack settles through the enclave's policy", () => {
	const fixture = JSON.parse(readFileSync(FIXTURE, "utf8"))
	const experimental = { ...fixture, bridge: { ...fixture.bridge, signer: { url: "http://127.0.0.1:19004" } } }
	expect([fixture, experimental].map((m) => settlesThroughPolicy(parseStackManifest(m)))).toEqual([false, true])
})
