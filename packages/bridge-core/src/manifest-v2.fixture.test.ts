import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { parseManifestV2Strict } from "./manifest-v2"

/**
 * Two manifests sandbox generation deploys wrote, kept as SHAPE fixtures: each records one deploy's inputs and the
 * addresses derived from them, and every derivation the schema enforces (portal CREATE2, the hub's token derivation, the
 * hub's constructor args) has to hold for it — so a schema or derivation change that no synthetic fixture would notice
 * reds here. `sandbox-manifest.json` binds the sandbox's ASP registry; `sandbox-manifest-no-registry.json`, written before
 * the sandbox bound one, holds the zero registry the schema still accepts.
 */
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures")
const FIXTURE = join(FIXTURES, "sandbox-manifest.json")
const TOKEN_ARTIFACT = join(
	dirname(fileURLToPath(import.meta.url)),
	"../../../contracts/bridge/aztec/labelled_token/target/labelled_token-LabelledToken.json",
)

describe("the sandbox generation manifest", () => {
	it.each([
		["sandbox-manifest.json", true],
		["sandbox-manifest-no-registry.json", false],
	])("parses %s strictly and re-derives every token", async (file, bound) => {
		const manifest = await parseManifestV2Strict(JSON.parse(readFileSync(join(FIXTURES, file), "utf8")))
		expect(manifest.network).toBe("sandbox")
		expect(manifest.bridge?.tokens.length).toBeGreaterThan(0)
		expect(BigInt(manifest.bridge?.l2.aspRegistry ?? "0x0") !== 0n).toBe(bound)
	})

	// The schema checks only the field's shape, and nothing else reads it.
	it("pins the committed LabelledToken artifact's bytes", () => {
		const sha = createHash("sha256").update(readFileSync(TOKEN_ARTIFACT)).digest("hex")
		expect(JSON.parse(readFileSync(FIXTURE, "utf8")).bridge.l2.tokenArtifactSha256).toBe(sha)
	})
})
