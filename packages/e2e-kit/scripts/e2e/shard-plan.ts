/**
 * Reads the browser suite's per-file durations from a green CI log, for `shard-durations.json`; the
 * shard reporter plans with them through the shared `planShards`.
 */
import type { Durations } from "../../../../scripts/shard-plan"

const LOG_LINE = /^([^\t]+)\t[^\t]*\t(\S+) (.*)$/
const RUNNING = /^Running \d+ tests? using \d+ workers?/
const TEST_END = /^\s*([✓✘-])\s+\d+ \[[^\]]+\] › /
/** Playwright prints a location relative to the config's directory; the reporter keys files relative to `testDir`. */
const SPEC_AT = /^(.+?\.spec\.ts):\d+:\d+ › /

type LogEvent =
	| { kind: "start"; job: string; at: number }
	| { kind: "test"; job: string; at: number; file: string; text: string }
	| { kind: "unreadable"; job: string; text: string }

const unattributable = ({ job, text }: { job: string; text: string }) =>
	new Error(`shard-plan: cannot attribute "${text.trim()}" in ${job}`)

/** A job's `Running N tests` line, a test's result line, a result line whose location does not parse, or
 *  null for any other line. */
function readLine(line: string, specRoot: string): LogEvent | null {
	const [, job, stamp, text] = LOG_LINE.exec(line) ?? []
	if (!job || !stamp || text === undefined) return null
	const at = Date.parse(stamp.replace(/(\.\d{3})\d+/, "$1"))
	if (RUNNING.test(text)) return { job, at, kind: "start" }
	const [end, mark] = TEST_END.exec(text) ?? []
	if (!end) return null
	const [, printed] = SPEC_AT.exec(text.slice(end.length)) ?? []
	if (!printed?.startsWith(specRoot)) return { kind: "unreadable", job, text }
	const file = printed.slice(specRoot.length)
	if (mark === "✘") throw new Error(`shard-plan: ${file} failed in ${job}; record from a green run`)
	return { job, at, kind: "test", file, text }
}

/**
 * Reads `gh run view <id> --log` of a green browser-suite run. A test costs the gap since the previous
 * test ended in its job (or since the job's `Running N tests` line), so a file's seconds include its
 * worker start and actor pool, which the reporter's own durations leave out.
 * @param specRoot `testDir` as the log prints it, relative to the config's directory and with a trailing
 *   slash (`../../apps/web/e2e/`); each location loses it, so the record keys files as the reporter plans them.
 * @throws on a failed test, whose time is not its cost; on a test line it cannot attribute (a location
 *   outside `specRoot` included), whose time would land on the next test; or on a log with no test lines.
 */
export function recordDurations(log: string, specRoot = ""): Durations {
	const last = new Map<string, number>()
	const files = new Map<string, { tests: number; seconds: number }>()
	for (const line of log.split("\n")) {
		const event = readLine(line, specRoot)
		if (!event) continue
		if (event.kind === "unreadable") throw unattributable(event)
		if (event.kind === "test") {
			const since = last.get(event.job)
			if (since === undefined) throw unattributable(event)
			const entry = files.get(event.file) ?? { tests: 0, seconds: 0 }
			entry.tests++
			entry.seconds += (event.at - since) / 1000
			files.set(event.file, entry)
		}
		last.set(event.job, event.at)
	}
	if (files.size === 0) throw new Error("shard-plan: the log holds no browser-suite test lines")
	return Object.fromEntries(
		[...files]
			.sort(([a], [b]) => (a < b ? -1 : 1))
			.map(([file, { tests, seconds }]) => [file, { tests, seconds: Math.round(seconds) }]),
	)
}
