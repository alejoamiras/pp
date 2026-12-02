import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

/**
 * No test-only entrypoint ships in a deployed class: each committed artifact exposes exactly its
 * production functions and the ones the #[aztec] macro generates. The token's list lives in
 * `packages/labelled-token/test/surface.test.ts`.
 */

const here = dirname(fileURLToPath(import.meta.url))
const CONTRACTS = join(here, "..", "..", "..", "contracts", "bridge", "aztec")

const GENERATED = ["offchain_receive", "public_dispatch", "sync_state"]

const SURFACES = [
	{
		name: "TokenBridgeHub",
		path: join(CONTRACTS, "token_bridge_hub", "target", "token_bridge_hub_contract-TokenBridgeHub.json"),
		declared: [
			"_exit_ticket",
			"_ragequit_ticket",
			"_register",
			"claim_from_pool",
			"constructor",
			"exit_private",
			"exit_private_pair",
			"exit_public",
			"portal_for",
			"ragequit",
			"register_token",
			"token_for",
		],
	},
	{
		name: "AspRootRegistry",
		path: join(CONTRACTS, "asp_registry", "target", "asp_registry-AspRootRegistry.json"),
		declared: [
			"constructor",
			"get_admin",
			"get_birth_intake",
			"get_current",
			"get_poster",
			"get_sizes",
			"post_root",
			"set_birth_intake",
			"set_poster",
		],
	},
] as const

describe("committed bridge Noir artifacts — function surface", () => {
	for (const s of SURFACES) {
		it(`${s.name} exposes exactly its declared functions and the macro's own`, () => {
			const artifact = JSON.parse(readFileSync(s.path, "utf8")) as { functions: { name: string }[] }
			expect(artifact.functions.map((f) => f.name).sort()).toEqual([...s.declared, ...GENERATED].sort())
		})
	}
})
