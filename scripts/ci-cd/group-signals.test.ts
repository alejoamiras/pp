import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

/**
 * A graceful signal sent to a whole process group reaches a command's helpers while the command may still
 * call them: bb.js's sync server, which Aztec starts in the caller's group, exits on it and leaves the
 * caller blocked for good. Only run-isolation's stop signals a group gracefully, once the command has gone.
 * Everywhere else a command stops through `killGroup` or `endGroup`, and a group gets only SIGKILL or the
 * liveness probe 0. Untracked files that git does not ignore count, so a file is checked before its first
 * commit.
 */
const ROOT = join(import.meta.dir, "..", "..")
const OWNERS = new Set([
	"packages/run-isolation/src/process-group.ts",
	"packages/run-isolation/src/watch.ts",
	"scripts/ci-cd/group-signals.test.ts",
])
const SOURCE = /\.(?:ts|mjs)$/
const SHELL = /\.(?:sh|ya?ml)$/

type Hit = { at: number; text: string }

const FORCED = /^(?:["'`]SIGKILL["'`]|0|9)$/
const CALLS = /\bprocess\.kill\s*\(|\bsignalGroup\s*\(/g
const QUOTES = new Set(['"', "'", "`"])
const OPENERS = new Set(["(", "[", "{"])
const CLOSERS = new Set([")", "]", "}"])

/** The last character of the string literal or comment that starts at `at`, or `at` when none does. */
function skipLiteral(text: string, at: number): number {
	const c = text[at] as string
	if (QUOTES.has(c)) {
		let i = at + 1
		while (i < text.length && text[i] !== c) i += text[i] === "\\" ? 2 : 1
		return i
	}
	const end = text.startsWith("/*", at) ? text.indexOf("*/", at + 2) + 1 : text.startsWith("//", at) ? text.indexOf("\n", at) - 1 : at
	return end < at ? text.length : end
}

/** The top-level arguments of the call whose "(" is at `open`, and where it closes; undefined if it never does. */
function callArgs(text: string, open: number): { args: string[]; end: number } | undefined {
	const args: string[] = []
	let depth = 0
	let start = open + 1
	for (let i = open; i < text.length; i++) {
		const c = text[i] as string
		const skipped = skipLiteral(text, i)
		if (skipped !== i) i = skipped
		else if (OPENERS.has(c)) depth++
		else if (CLOSERS.has(c) && --depth === 0) {
			args.push(text.slice(start, i).trim())
			return { args, end: i + 1 }
		} else if (c === "," && depth === 1) {
			args.push(text.slice(start, i).trim())
			start = i + 1
		}
	}
	return undefined
}

/** An argument without its comments, and unwrapped from any parentheses around the whole of it. */
function bare(arg: string): string {
	let a = arg
		.replaceAll(/\/\*[\s\S]*?\*\//g, " ")
		.replaceAll(/\/\/[^\n]*/g, " ")
		.trim()
	while (a.startsWith("(")) {
		const inner = callArgs(a, 0)
		if (inner?.end !== a.length || inner.args.length !== 1) break
		a = inner.args[0] as string
	}
	return a
}

/** `process.kill` on a negative pid or 0, and `signalGroup`, unless the signal is a literal SIGKILL or 0. */
function sourceHits(text: string): Hit[] {
	const hits: Hit[] = []
	for (const m of text.matchAll(CALLS)) {
		const call = callArgs(text, m.index + m[0].length - 1)
		if (call === undefined) continue
		const [target = "", signal = ""] = call.args.map(bare)
		const group = m[0].startsWith("signalGroup") || target.startsWith("-") || target === "0"
		if (group && !FORCED.test(signal)) hits.push({ at: m.index, text: text.slice(m.index, call.end) })
	}
	return hits
}

const SHELL_KILL = /(?:^|[\s;&|(`/])kill((?:[ \t]+[^\s;&|)`#]+)+)/gm
const SHELL_FORCED = new Set(["KILL", "SIGKILL", "9", "0"])

/** A shell `kill` aimed at a group (`-<pgid>` or 0) with any signal but KILL, 9 or 0; TERM when none is named. */
function shellHits(original: string): Hit[] {
	const hits: Hit[] = []
	// The shell drops each "\\\n" outright; padding the joined line's end keeps every later offset in place.
	const text = original.replaceAll(/(?:[^\n]*\\\n)+[^\n]*/g, (run) => {
		const joined = run.replaceAll("\\\n", "")
		return joined + " ".repeat(run.length - joined.length)
	})
	for (const m of text.matchAll(SHELL_KILL)) {
		const args = m[1]
			.trim()
			.split(/[ \t]+/)
			.map((t) => t.replaceAll(/["']/g, ""))
		let signal = "TERM"
		let i = 0
		if (args[0] === "-s" || args[0] === "-n") [signal, i] = [args[1] ?? "", 2]
		else if (args[0]?.startsWith("-") && args[0] !== "--") [signal, i] = [args[0].slice(1), 1]
		const targets = args.slice(i).filter((t) => t !== "--")
		const group = targets.some((t) => t === "0" || /^-[$\d{]/.test(t))
		if (group && !SHELL_FORCED.has(signal.toUpperCase())) hits.push({ at: m.index, text: m[0].trim() })
	}
	return hits
}

test("the matchers catch a graceful group signal in every spelling and pass SIGKILL, 0 and single pids", () => {
	const source = [
		'process.kill(-pgid, "SIGTERM")',
		"process.kill(-pgid)",
		'process.kill(0, "SIGINT")',
		"process.kill(-(child.pid as number), 'SIGHUP')",
		'signalGroup(pgid, "SIGTERM")',
		"signalGroup(pgid, sig)",
		'process.kill(-pgid, "SIGKILL")',
		"process.kill(-pgid, 0)",
		'process.kill(pid, "SIGTERM")',
		"process.kill(process.pid, s)",
		'signalGroup(pgid, "SIGKILL")',
		"signalGroup(g, 0)",
		'process.kill(-Number(pgid), "SIGTERM")',
		'signalGroup(Number(pgid), "SIGTERM")',
		'process.kill(-Number(pgid), "SIGKILL")',
		'process.kill(\n\t-pgid,\n\t"SIGTERM",\n)',
		'process.kill((-pgid), "SIGTERM")',
		'process.kill(/* group */ -pgid, "SIGTERM")',
		'process.kill(-pgid, /* don\'t */ "SIGTERM")',
		'process.kill(-pgid, /* forced */ "SIGKILL")',
		'process.kill(-pgid, // forced\n\t"SIGKILL")',
	]
	expect(source.map((s) => `${s}: ${sourceHits(s).length}`)).toEqual([
		'process.kill(-pgid, "SIGTERM"): 1',
		"process.kill(-pgid): 1",
		'process.kill(0, "SIGINT"): 1',
		"process.kill(-(child.pid as number), 'SIGHUP'): 1",
		'signalGroup(pgid, "SIGTERM"): 1',
		"signalGroup(pgid, sig): 1",
		'process.kill(-pgid, "SIGKILL"): 0',
		"process.kill(-pgid, 0): 0",
		'process.kill(pid, "SIGTERM"): 0',
		"process.kill(process.pid, s): 0",
		'signalGroup(pgid, "SIGKILL"): 0',
		"signalGroup(g, 0): 0",
		'process.kill(-Number(pgid), "SIGTERM"): 1',
		'signalGroup(Number(pgid), "SIGTERM"): 1',
		'process.kill(-Number(pgid), "SIGKILL"): 0',
		'process.kill(\n\t-pgid,\n\t"SIGTERM",\n): 1',
		'process.kill((-pgid), "SIGTERM"): 1',
		'process.kill(/* group */ -pgid, "SIGTERM"): 1',
		'process.kill(-pgid, /* don\'t */ "SIGTERM"): 1',
		'process.kill(-pgid, /* forced */ "SIGKILL"): 0',
		'process.kill(-pgid, // forced\n\t"SIGKILL"): 0',
	])
	const shell = [
		"kill -TERM -- -$PGID",
		'kill -- "-$pgid"',
		"kill -s INT -- -123",
		'  kill -INT -"$pgid" || true',
		"kill 0",
		`x && kill -HUP -- "-\${PGID}"`,
		'kill -KILL -- "-$pgid"',
		"kill -9 -- -$pgid",
		'kill -0 -- "-$pgid" 2>/dev/null && echo up',
		'kill "$TXE_PID" 2>/dev/null',
		"stop with: kill -TERM $SANDBOX_PID (the leader alone)",
		"kill -s KILL -- -1",
		"pkill -f anvil",
		"kill -TERM \\\n  -- -$PGID",
		'kill -TERM -- -\\\n"$PGID"',
	]
	expect(shell.map((s) => `${s}: ${shellHits(s).length}`)).toEqual([
		"kill -TERM -- -$PGID: 1",
		'kill -- "-$pgid": 1',
		"kill -s INT -- -123: 1",
		'  kill -INT -"$pgid" || true: 1',
		"kill 0: 1",
		`x && kill -HUP -- "-\${PGID}": 1`,
		'kill -KILL -- "-$pgid": 0',
		"kill -9 -- -$pgid: 0",
		'kill -0 -- "-$pgid" 2>/dev/null && echo up: 0',
		'kill "$TXE_PID" 2>/dev/null: 0',
		"stop with: kill -TERM $SANDBOX_PID (the leader alone): 0",
		"kill -s KILL -- -1: 0",
		"pkill -f anvil: 0",
		"kill -TERM \\\n  -- -$PGID: 1",
		'kill -TERM -- -\\\n"$PGID": 1',
	])
})

test("no file outside run-isolation's stop sends a graceful signal to a process group", () => {
	const files = Bun.spawnSync(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: ROOT })
		.stdout.toString()
		.split("\0")
		.filter((f) => (SOURCE.test(f) || SHELL.test(f)) && !OWNERS.has(f))
	expect(files.length).toBeGreaterThan(300)
	const found: string[] = []
	for (const f of files) {
		let text: string
		try {
			text = readFileSync(join(ROOT, f), "utf8")
		} catch {
			continue
		}
		for (const h of SOURCE.test(f) ? sourceHits(text) : shellHits(text))
			found.push(`${f}:${text.slice(0, h.at).split("\n").length}: ${h.text}`)
	}
	expect(found).toEqual([])
})
