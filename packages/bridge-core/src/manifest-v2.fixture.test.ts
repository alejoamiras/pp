import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { parseManifestV2Strict } from "./manifest-v2"

/**
 * A real manifest a sandbox generation deploy produced, its ASP registry bound, kept as a SHAPE
 * fixture: its L1 addresses come from the deployer's nonce and are not reproducible, but every
 * derivation the schema enforces (portal CREATE2, the hub's token derivation, the hub's constructor
 * args) has to hold for it — so a schema or derivation change that no synthetic fixture would notice
 * reds here.
 */
const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "sandbox-manifest.json")
const TOKEN_ARTIFACT = join(
	dirname(fileURLToPath(import.meta.url)),
	"../../../contracts/bridge/aztec/labelled_token/target/labelled_token-LabelledToken.json",
)

describe("the sandbox generation manifest", () => {
	it("parses strictly and re-derives every token", async () => {
		const manifest = await parseManifestV2Strict(JSON.parse(readFileSync(FIXTURE, "utf8")))
		expect(manifest.network).toBe("sandbox")
		expect(manifest.bridge?.tokens.length).toBeGreaterThan(0)
	})

	// The schema checks only the field's shape, and nothing else reads it.
	it("pins the committed LabelledToken artifact's bytes", () => {
		const sha = createHash("sha256").update(readFileSync(TOKEN_ARTIFACT)).digest("hex")
		expect(JSON.parse(readFileSync(FIXTURE, "utf8")).bridge.l2.tokenArtifactSha256).toBe(sha)
	})
})
