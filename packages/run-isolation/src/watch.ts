/**
 * The leader of a group `spawnWatched` starts: runs one command as its child, in this group, and ends
 * the group when the process that spawned it dies by any death. That parent holds the only other end of
 * fd 3, so the kernel closes it with the parent and a read here sees end-of-file.
 *
 * Argument: the JSON `WatchSpec`. While the parent lives this process forwards the first stop signal it
 * gets to the command, ignores later ones, and exits as the command did once it has.
 */
import { type ChildProcess, spawn } from "node:child_process"
import { createReadStream, writeSync } from "node:fs"
import { Socket } from "node:net"
import { constants } from "node:os"
import { type RowRef, releaseNamed } from "./ports.ts"
import { othersRunning, type StopHead, stopGroup } from "./process-group.ts"

export interface WatchSpec {
	cmd: string
	args: string[]
	/** The spawning process's pid; this process's ppid stops naming it once that process has died. */
	parent: number
	/** The registry rows this group's ports hold, released once the group is seen empty after its parent died. */
	release: RowRef[]
	/** The registry those rows live in, fixed by the parent: the command's environment need not name it. */
	registry: string
	graceMs: number
}

const spec = JSON.parse(process.argv[2] ?? "") as WatchSpec
const parentDied = () => process.ppid !== spec.parent

/** Synchronous, so it lands before an exit; a reader already gone is not this process's concern. */
const say = (line: string) => {
	try {
		writeSync(2, `${line}\n`)
	} catch {}
}

let orphaned = false
let child: ChildProcess | undefined
const commandRuns = () => child?.pid !== undefined && child.exitCode === null && child.signalCode === null

// One graceful signal reaches the command. A second would find its `once` listener spent and could end it
// before its teardown: a stopper's signal followed by this process's own orphan path, or a group signal.
let forwarded = false
const forward = (s: NodeJS.Signals) => {
	if (forwarded || !commandRuns()) return
	forwarded = true
	try {
		child?.kill(s)
	} catch {}
}
const HELD = ["SIGTERM", "SIGINT", "SIGHUP"] as const
const forwarders = new Map(HELD.map((s) => [s, () => forward(s)] as const))
for (const [s, listener] of forwarders) process.on(s, listener)

const commandExited = (ms: number) =>
	new Promise<void>((resolve) => {
		if (!commandRuns()) return resolve()
		const timer = setTimeout(resolve, Math.max(0, ms))
		child?.once("exit", () => {
			clearTimeout(timer)
			resolve()
		})
	})

/**
 * The command as `stopGroup` drives it, from this group's own leader: no other group can be named here.
 * Defined before the spawn, whose synchronous failure can already take the orphan path.
 */
const head: StopHead = {
	running: commandRuns,
	signal: forward,
	exited: commandExited,
	killCommand: () => (commandRuns() && child?.kill("SIGKILL") ? `command ${child.pid}` : undefined),
	owns: () => true,
}

let spawned: ChildProcess
try {
	spawned = spawn(spec.cmd, spec.args, { stdio: "inherit" })
} catch (err) {
	say(`could not start ${spec.cmd}: ${(err as Error).message}`)
	if (parentDied()) await parentGone()
	process.exit(127)
}
child = spawned
// On a command's exit or failure the parent may be dead with its end-of-file not read yet; the group
// still needs the orphan path then.
spawned.on("error", (err) => {
	say(`could not start ${spec.cmd}: ${err.message}`)
	if (parentDied()) void parentGone()
	else if (!orphaned) process.exit(127)
})
spawned.on("exit", (code, signal) => {
	if (parentDied()) void parentGone()
	else if (!orphaned) mirror(code, signal)
})

/** Ends this process the way the command ended, so its spawner reads the command's exit. */
function mirror(code: number | null, signal: NodeJS.Signals | null): void {
	if (!signal) process.exit(code ?? 1)
	const listener = forwarders.get(signal as (typeof HELD)[number])
	if (listener) process.off(signal, listener)
	process.kill(process.pid, signal)
	// A signal whose default this runtime ignores (SIGPIPE) never ends it: fall back to the shell's convention.
	setTimeout(() => {
		if (!orphaned) process.exit(128 + (constants.signals[signal] ?? 0))
	}, 100)
}

/** Frees the named rows; a failure leaves them, and says which in the command's log. */
async function release(): Promise<boolean> {
	if (spec.release.length === 0) return true
	if (await releaseNamed(spec.release, spec.registry).catch(() => false)) return true
	const rows = spec.release.map((r) => `${r.service} ${r.port} (${r.owner})`).join(", ")
	say(`could not release ${rows} from ${spec.registry}; remove them by hand`)
	return false
}

async function parentGone(): Promise<void> {
	if (orphaned) return
	orphaned = true
	try {
		// The dead parent's deadline died with it: the grace starts now, whether or not a stop was forwarded.
		await stopGroup(process.pid, head, spec.graceMs, { self: process.pid })
		// A port is free in the registry only once nothing in the group can still hold it.
		if (!othersRunning(process.pid, process.pid)) process.exit((await release()) ? 0 : 1)
	} catch {}
	// Something outlived the stop (or there is no trustworthy /proc to tell): the whole group goes at once,
	// this leader with it, and the rows stay.
	process.kill(0, "SIGKILL")
}

// Node reads a file stream in its thread pool, where a read parked on this fd holds up process.exit for
// good; Bun's net.Socket never sees this fd's end-of-file. Each runtime gets the reader that works in it.
const watch = process.versions.bun ? createReadStream("", { fd: 3 }) : new Socket({ fd: 3, readable: true, writable: false })
watch.on("data", () => {})
watch.once("end", () => void parentGone())
watch.once("error", () => void parentGone())
