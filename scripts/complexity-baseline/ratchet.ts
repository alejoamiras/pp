/**
 * The shrink-only ratchet of the complexity baseline: this tree's manifest against the PR base
 * branch's. `check.ts` holds the tree to the manifest, so a manifest edited by hand together with
 * its directive passes there; only this comparison sees the set grow. CI runs it on pull requests:
 * `bun scripts/complexity-baseline/ratchet.ts <base-manifest.json> [--moves-approved]`.
 */
import { readFileSync } from "node:fs"
import { type BaselineManifest, diffEntries, hasEntries, ratchetViolations } from "./scan"

/** Every growth of the acceptance set from `base` to `head`. A Biome bump (the two pins differ)
 *  is the one change allowed to add or raise acceptances, as `generate.ts --adopt` is; the tree's
 *  pin is held to the installed Biome by `check.ts`. A base with no entries is refused. */
export function ratchetAgainstBase(base: BaselineManifest, head: BaselineManifest, movesApproved: boolean): string[] {
	if (!hasEntries(base)) return ["the base branch's manifest carries no per-acceptance entries"]
	const violations = ratchetViolations(diffEntries(base.accepted, head.accepted), { movesApproved })
	return base.biomeVersion === head.biomeVersion ? violations : []
}

if (import.meta.main) {
	const [basePath] = process.argv.slice(2)
	if (!basePath) {
		console.error("usage: ratchet.ts <base-manifest.json> [--moves-approved]")
		process.exit(2)
	}
	const read = (p: string): BaselineManifest => JSON.parse(readFileSync(p, "utf8"))
	const violations = ratchetAgainstBase(
		read(basePath),
		read("scripts/complexity-baseline/manifest.json"),
		process.argv.includes("--moves-approved"),
	)
	if (violations.length > 0) {
		console.error("complexity-baseline ratchet FAILED: the baseline only shrinks (AGENTS.md, complexity budgets):")
		for (const v of violations) console.error(`  ${v}`)
		process.exit(1)
	}
	console.log("complexity-baseline ratchet OK — nothing added, raised or moved against the base branch")
}
