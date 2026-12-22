/**
 * The shrink-only ratchet of the complexity baseline: this tree's manifest against the PR base
 * branch's. `check.ts` holds the tree to the manifest, so a manifest edited by hand together with
 * its directive passes there; only this comparison sees the set grow. CI runs it on pull requests:
 * `bun scripts/complexity-baseline/ratchet.ts <base-manifest.json> [--moves-approved]`.
 */
import { readFileSync } from "node:fs"
import { type BaselineManifest, diffEntries, hasEntries, ratchetViolations } from "./scan"

/** The version an exact pin names (`2.5.13`, `=2.5.13`); a range names none. */
const exactVersion = (pin: string) => /^=?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(pin.trim())?.[1]

/** Every growth of the acceptance set from `base` to `head`. A Biome upgrade, from one exact version
 *  to a later one, is the one change allowed to add or raise acceptances, as `generate.ts --adopt`
 *  is; a respelled pin, a range or a downgrade is not. A move the diff pairs (same rule, stamp and
 *  sentence) needs the label either way; one whose score the upgrade changed reads as a removal and
 *  an addition, which the upgrade allows. A base with no entries is refused. */
export function ratchetAgainstBase(base: BaselineManifest, head: BaselineManifest, movesApproved: boolean): string[] {
	if (!hasEntries(base)) return ["the base branch's manifest carries no per-acceptance entries"]
	const diff = diffEntries(base.accepted, head.accepted)
	const from = exactVersion(base.biomeVersion)
	const to = exactVersion(head.biomeVersion)
	const bumped = from !== undefined && to !== undefined && Bun.semver.order(from, to) < 0
	return ratchetViolations(bumped ? { ...diff, added: [], restamped: [] } : diff, { movesApproved })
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
