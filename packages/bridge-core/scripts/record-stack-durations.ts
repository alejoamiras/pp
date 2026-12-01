#!/usr/bin/env bun
/**
 * `bun run stack:durations <run-id>`: rewrites `test/integration/stack/shard-durations.json` from the
 * `bridge-stack-report-*` artifacts of a green CI run (`<report.json>...` reads local vitest JSON reports
 * instead). A file costs its report's wall-clock, its hooks included.
 */
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

type Report = {
	testResults: { name: string; status: string; startTime: number; endTime: number; assertionResults: unknown[] }[]
}
const SUITE = "test/integration/stack/"

/**
 * The record of every file in `reports`, keyed from `test/integration/stack/` on whatever checkout ran it.
 * @throws on a file that did not pass, whose time is not its cost; on a file in two reports; on no files.
 */
export function durationsOf(reports: readonly Report[]): Record<string, { tests: number; seconds: number }> {
	const files = new Map<string, { tests: number; seconds: number }>()
	for (const { name, status, startTime, endTime, assertionResults } of reports.flatMap((r) => r.testResults)) {
		const at = name.lastIndexOf(`/${SUITE}`)
		if (at < 0) throw new Error(`stack:durations: ${name} is not a stack file`)
		const file = name.slice(at + 1)
		if (status !== "passed") throw new Error(`stack:durations: ${file} ${status}; record from a green run`)
		if (files.has(file)) throw new Error(`stack:durations: ${file} is in two reports`)
		files.set(file, { tests: assertionResults.length, seconds: Math.round((endTime - startTime) / 1000) })
	}
	if (files.size === 0) throw new Error("stack:durations: the reports hold no stack files")
	return Object.fromEntries([...files].sort(([a], [b]) => (a < b ? -1 : 1)))
}

/** The reports a run's artifacts hold, fetched through `gh` into a directory under the cache it removes. */
function downloaded(run: string): Report[] {
	const base = join(homedir(), ".cache", "pp")
	mkdirSync(base, { recursive: true })
	const dir = mkdtempSync(join(base, "stack-durations-"))
	try {
		const gh = spawnSync("gh", ["run", "download", run, "-p", "bridge-stack-report-*", "-D", dir], { stdio: "inherit" })
		if (gh.status !== 0) throw new Error(`stack:durations: gh run download ${run} failed`)
		return readdirSync(dir, { recursive: true, encoding: "utf8" })
			.filter((f) => f.endsWith(".json"))
			.map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as Report)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
}

if (import.meta.main) {
	const args = process.argv.slice(2).filter((a) => a !== "--")
	if (args.length === 0) throw new Error("usage: bun run stack:durations <run-id> | <report.json>...")
	const reports =
		args.length === 1 && /^\d+$/.test(args[0]!) ? downloaded(args[0]!) : args.map((f) => JSON.parse(readFileSync(f, "utf8")) as Report)
	const out = join(dirname(fileURLToPath(import.meta.url)), "..", SUITE, "shard-durations.json")
	writeFileSync(out, `${JSON.stringify(durationsOf(reports), null, "\t")}\n`)
	console.log(`wrote ${out}`)
}
