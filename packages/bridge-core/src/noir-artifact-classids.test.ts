import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { loadContractArtifact } from "@aztec-labs/stdlib/abi"
import { getContractClassFromArtifact } from "@aztec-labs/stdlib/contract"
import { describe, expect, it } from "vitest"

/**
 * Supply-chain tripwire: each committed bridge artifact must derive its pinned class id (bytecode + ABI, the
 * on-chain identity) and self-report the pinned toolchain. Re-pin only after `contracts/bridge/aztec/scripts/compile.sh`
 * rebuilds it on that toolchain; CI's `compile.sh --check` proves source parity.
 */

const here = dirname(fileURLToPath(import.meta.url))
const CONTRACTS = join(here, "..", "..", "..", "contracts", "bridge", "aztec")

const PINS = [
	{
		// The any-ERC-20 hub. Source parity with this artifact is checked by
		// `contracts/bridge/aztec/scripts/compile.sh --check` (a rebuild must derive this id).
		name: "TokenBridgeHub",
		path: join(CONTRACTS, "token_bridge_hub", "target", "token_bridge_hub_contract-TokenBridgeHub.json"),
		classId: "0x2c028b020a20abb16cf050e9fda0d867997a6451142a610db253102917486571",
	},
	{
		// The token class every hub derives; the hub's keystone vectors and the manifest pin it too.
		name: "LabelledToken",
		path: join(CONTRACTS, "labelled_token", "target", "labelled_token-LabelledToken.json"),
		classId: "0x033453641d5f56e24104adb7f4fd4202434b5c4936c6550e2664088962e42363",
	},
	{
		name: "AspRootRegistry",
		path: join(CONTRACTS, "asp_registry", "target", "asp_registry-AspRootRegistry.json"),
		classId: "0x0bf0db5436f061863a61fd05b88c4dbf1167288420730886ca0af668979171d7",
	},
	{
		// Test-only consumer of the registry's library; committed for the network suite, never exported.
		name: "AspRegistryProbe",
		path: join(CONTRACTS, "asp_registry_probe", "target", "asp_registry_probe-AspRegistryProbe.json"),
		classId: "0x0cc65394d462ceb12b6d8cc073a852ae73371bab73732ecce4de23a7794df628",
	},
] as const

describe("committed bridge Noir artifacts — class-id tripwire (6.0.0)", () => {
	for (const pin of PINS) {
		it(`${pin.name} derives its pinned class id`, async () => {
			const artifact = loadContractArtifact(JSON.parse(readFileSync(pin.path, "utf8")))
			const cls = await getContractClassFromArtifact(artifact)
			expect(cls.id.toString()).toBe(pin.classId)
		})
	}

	it("every artifact self-reports aztec_version 6.0.0", () => {
		for (const pin of PINS) {
			const raw = JSON.parse(readFileSync(pin.path, "utf8")) as { aztecVersion?: string; aztec_version?: string }
			expect(raw.aztecVersion ?? raw.aztec_version).toBe("6.0.0")
		}
	})
})
