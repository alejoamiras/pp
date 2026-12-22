/**
 * `bun run record-fixtures`: records the policy's fixtures into `packages/tee-policy/fixtures/` by running
 * `policy.record.test.ts` on the local stack `PP_STACK_MANIFEST` names, which must be the experimental generation's,
 * or else on one `with-stack.ts` boots and stops for this run. `--live` (the nightly `policy-recordings` suite) records
 * only `LIVE_CASES` (`./live-cases`), into a fresh folder under `~/.cache/pp/recordings/` that it keeps, and then holds
 * that folder to `fixtures:check`; it never writes the committed files.
 */
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { fileProblems, LOCAL_CHAIN_ID, type Recording, RECORDINGS, RecordingSchema, settledProblems } from "@pp/tee-policy/fixtures"
import { parseStackManifest, type StackManifest } from "../src/stack-manifest"
import { LIVE_CASES } from "./live-cases"
import { stackTestsArgv } from "./stack-tests"

/**
 * The manifest at `path`, refused unless it is the local chain's; for that chain its schema refuses every URL off
 * this host, so a recording never reads a public node.
 * @throws Error without a path, or for any other chain
 */
export function localStack(path: string | undefined): StackManifest {
	if (!path) throw new Error("PP_STACK_MANIFEST is not set: start a stack with `bun run demo --keep`")
	const m = parseStackManifest(JSON.parse(readFileSync(path, "utf8")))
	if (m.chainId !== LOCAL_CHAIN_ID) throw new Error(`fixtures are recorded on the local chain ${LOCAL_CHAIN_ID} only, not ${m.chainId}`)
	return m
}

/**
 * The test-name filter for `cases`: each case's title starts with its recordings' names and a colon, which no other
 * title holds. A renamed case then matches nothing, and the suite's pinned count fails.
 * @throws Error for a name that is no recording's; names are kebab-case, so none needs escaping
 */
export function liveFilter(cases = LIVE_CASES): string {
	const unknown = cases.flat().filter((n) => !RECORDINGS.some((s) => s.name === n))
	if (unknown.length > 0) throw new Error(`not a recording: ${unknown.join(", ")}`)
	return cases.map((names) => `${names.join(", ")}:`).join("|")
}

/**
 * `fixtures:check` on a folder other than the committed one, which must hold exactly the recordings `asked`, each
 * settle beside the validity recording it settles.
 */
export async function folderProblems(dir: string, asked: readonly string[]): Promise<string[]> {
	const held = readdirSync(dir)
		.filter((f) => f.endsWith(".json"))
		.map((f) => f.slice(0, -5))
		.sort()
	const texts = held.map((n) => readFileSync(join(dir, `${n}.json`), "utf8"))
	const each = await Promise.all(held.map((n, i) => fileProblems(n, texts[i]!, RECORDINGS)))
	// A file that does not parse, or names another recording, is already a problem of its own.
	const parsed = await Promise.all(
		texts.map(async (t) => {
			try {
				return await RecordingSchema.parseAsync(JSON.parse(t))
			} catch {
				return undefined
			}
		}),
	)
	const recordings = parsed.filter((r, i): r is Recording => r?.name === held[i])
	return [
		...asked.filter((n) => !held.includes(n)).map((n) => `${n} was not recorded`),
		...held.filter((n) => !asked.includes(n)).map((n) => `${n} was not asked for`),
		...each.flat(),
		...(await settledProblems(recordings, RECORDINGS)),
	]
}

/** Records `LIVE_CASES` through `record` into a fresh folder, then holds it to `fixtures:check`; the exit status. */
async function live(record: (filter: string, out: string) => number): Promise<number> {
	const filter = liveFilter()
	const base = join(homedir(), ".cache", "pp", "recordings")
	mkdirSync(base, { recursive: true })
	const out = mkdtempSync(join(base, "live-"))
	const status = record(filter, out)
	if (status !== 0) return status
	const problems = await folderProblems(out, LIVE_CASES.flat())
	for (const p of problems) console.error(`policy-recordings: ${p}`)
	console.info(`policy-recordings: ${problems.length} problem(s) in the ${LIVE_CASES.flat().length} recordings under ${out}`)
	return problems.length === 0 ? 0 : 1
}

if (import.meta.main) {
	const attached = process.env.PP_STACK_MANIFEST
	if (attached) localStack(attached)
	const record = (extra: readonly string[], env: Record<string, string>) => {
		const [cmd, ...args] = stackTestsArgv(["--experimental", "--config", "vitest.record.config.ts", ...extra], Boolean(attached))
		const cwd = join(dirname(fileURLToPath(import.meta.url)), "..")
		return spawnSync(cmd!, args, { cwd, stdio: "inherit", env: { ...process.env, PP_RECORD_FIXTURES: "1", ...env } }).status ?? 1
	}
	process.exit(
		process.argv.includes("--live") ? await live((filter, out) => record(["-t", filter], { PP_RECORD_OUT: out })) : record([], {}),
	)
}
