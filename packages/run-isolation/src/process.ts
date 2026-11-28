import { type ChildProcess, type IOType, spawn } from "node:child_process"
import { closeSync, mkdirSync, openSync } from "node:fs"
import { dirname } from "node:path"
import { type RowRef, registryPath } from "./ports.ts"
import { groupAlive, KILL_SETTLE_MS, killCommandOf, LAUNCHER, type StopHead, type StopOptions, stopGroup } from "./process-group.ts"
import type { WatchSpec } from "./watch.ts"

/** What a watched group's leader does once the process that spawned it has died. */
export interface Watch {
	/** The registry rows the group's ports hold; released only once the leader sees the group empty. */
	release?: RowRef[]
	/** How long the group gets between SIGTERM and SIGKILL. */
	graceMs?: number
}

type Stdio = [IOType | number, IOType | number, IOType | number]

/**
 * Spawns `cmd` in a process group of its own that ends when this process dies by any death, SIGKILL
 * included. The group's leader is a small launcher (`watch.ts`, run by this process's own runtime) whose
 * child is `cmd`, in the same group and with the given stdio. The launcher holds a pipe whose other end
 * only this process holds; when that end closes it stops the group by `stopGroup`'s policy within
 * `graceMs` of that moment, releases `watch.release` once every other member has stopped, and exits. A
 * member that needed SIGKILL takes the whole group with it, the launcher included, and the rows stay.
 *
 * The parent is the process that calls this: under vitest's `forks` pool the worker, under `threads` the
 * vitest process itself, whose end closes only when it exits. While the parent lives, the launcher
 * forwards the first SIGTERM, SIGINT or SIGHUP it gets to `cmd` and ignores later ones, and exits as `cmd`
 * did. A signal sent to the whole group reaches `cmd` twice. A member `cmd` leaves behind after it exits is
 * no longer watched. The returned child's `stdio[3]` is the watch: closing it ends the group as this
 * process's death would.
 *
 * Give `cmd` files (as `spawnOwned` does), not pipes, for output: a pipe's reader is this process, and a
 * command whose output has no reader may not stop on SIGTERM (the Aztec node does not). Such a group takes
 * the SIGKILL path, and its rows stay.
 */
export function spawnWatched(
	cmd: string,
	args: string[],
	options: { stdio: Stdio; env?: NodeJS.ProcessEnv },
	watch: Watch = {},
): ChildProcess {
	const spec: WatchSpec = {
		cmd,
		args,
		parent: process.pid,
		release: watch.release ?? [],
		registry: registryPath(),
		graceMs: watch.graceMs ?? 5_000,
	}
	// Bun would load a .env from the working directory into the environment `cmd` inherits; Node warns on
	// stripping the launcher's types.
	const flags = process.versions.bun ? ["--no-env-file"] : ["--no-warnings"]
	return spawn(process.execPath, [...flags, LAUNCHER, JSON.stringify(spec)], {
		stdio: [...options.stdio, "pipe"],
		detached: true,
		env: options.env,
	})
}

/** A spawned group leader plus the one authority on whether it still runs: its own exit or spawn error. */
export interface OwnedChild {
	child: ChildProcess
	/** Undefined while the child runs; afterwards how it ended. */
	exitReason: () => string | undefined
	hasExited: () => boolean
	exited: Promise<void>
}

/**
 * Spawns `cmd` in a watched process group (`spawnWatched`) writing both streams straight to `logFile`,
 * which no death order can leave without a reader. A command that cannot start ends `exited` with exit
 * code 127, and the log says why.
 */
export function spawnOwned(cmd: string, args: string[], logFile: string, env: NodeJS.ProcessEnv, watch: Watch = {}): OwnedChild {
	mkdirSync(dirname(logFile), { recursive: true })
	const log = openSync(logFile, "a", 0o600)
	let child: ChildProcess
	try {
		child = spawnWatched(cmd, args, { stdio: ["ignore", log, log], env }, watch)
	} finally {
		closeSync(log)
	}
	return own(child)
}

/** Tracks a child spawned with `detached: true`. A child that cannot start ends `exited` with a reason instead of an uncaught `error`. */
export function own(child: ChildProcess): OwnedChild {
	let reason: string | undefined
	const exited = new Promise<void>((resolve) => {
		child.once("exit", (code, signal) => {
			reason = signal ? `killed by ${signal}` : `exit code ${code}`
			resolve()
		})
		// Without a pid there is no process, and so no exit event: the spawn itself failed.
		child.on("error", (err) => {
			if (child.pid !== undefined) return
			reason = `could not start ${child.spawnfile}: ${err.message}`
			resolve()
		})
	})
	return { child, exitReason: () => reason, hasExited: () => reason !== undefined, exited }
}

function exitedWithin(owned: OwnedChild, ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms)
		void owned.exited.then(() => {
			clearTimeout(timer)
			resolve()
		})
	})
}

/** EPERM still means the pid exists, held by another user. */
function processExists(pid: number): boolean {
	try {
		process.kill(pid, 0)
		return true
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "EPERM"
	}
}

/**
 * Whether `-pid` still names the group `owned` leads. After the leader exits, a running member keeps
 * the number reserved, so a running group whose number names no process is still this one; a process
 * holding the number got it after the group ended and is a stranger. Assumes the number is not handed
 * out again, and its new group orphaned, within one run.
 */
export function ownsGroup(owned: OwnedChild): boolean {
	const pid = owned.child.pid
	if (pid === undefined) return false
	return !owned.hasExited() || (groupAlive(pid) && !processExists(pid))
}

/** `owned`'s leader as `stopGroup` drives it: through its unreaped `ChildProcess`, so no reused pid is signalled. */
function ownedHead(owned: OwnedChild, pid: number): StopHead {
	const send = (s: NodeJS.Signals) => {
		try {
			return owned.child.kill(s)
		} catch {
			return false
		}
	}
	return {
		running: () => !owned.hasExited(),
		signal: (s) => void send(s),
		exited: (ms) => exitedWithin(owned, Math.max(0, ms)),
		killCommand: () => killCommandOf(pid, () => send("SIGKILL")),
		owns: () => ownsGroup(owned),
	}
}

/**
 * Ends the group `owned` leads, and nothing else, by `stopGroup`'s policy: the graceful signal (`o.signal`,
 * default SIGTERM) to the leader alone, which a launcher forwards to its command; the rest of the group only
 * once the command has gone; SIGKILL only past `graceMs`. Resolves with whether the group is gone, once
 * `owned`'s exit has been observed, so `exitReason()` is set. Calls while one is under way share it, so the
 * leader never gets a second graceful signal.
 */
export async function killGroup(owned: OwnedChild, graceMs = 5_000, o: StopOptions = {}): Promise<boolean> {
	const pid = owned.child.pid
	if (pid === undefined) {
		// A spawn that failed leaves no group, but its `error`, which sets the reason, can still be on its way.
		await exitedWithin(owned, KILL_SETTLE_MS)
		return owned.hasExited()
	}
	const gone = await stopGroup(pid, ownedHead(owned, pid), graceMs, o)
	// A stop already under way for this pgid, started by number, waited for that leader, not for this child.
	if (!owned.hasExited()) await exitedWithin(owned, KILL_SETTLE_MS)
	return gone && owned.hasExited()
}

const SIGNALS = ["SIGINT", "SIGTERM"] as const
const live = new Set<CleanupStack>()
let hooked = false
let shuttingDown = false

/**
 * Children are their own group leaders, so they outlive a parent killed by a signal unless it reaps
 * them: the first SIGINT/SIGTERM runs every live cleanup, including any already under way, and then
 * re-raises. Repeats are ignored so they cannot kill the parent mid-teardown.
 */
function onSignal(sig: NodeJS.Signals): void {
	if (shuttingDown) return
	shuttingDown = true
	void Promise.allSettled([...live].map((c) => c.run())).finally(() => {
		for (const s of SIGNALS) process.removeListener(s, onSignal)
		process.kill(process.pid, sig)
	})
}

function hookSignals(): void {
	if (hooked) return
	hooked = true
	for (const sig of SIGNALS) process.on(sig, onSignal)
}

/** Calls the async cleanups in reverse registration order; every one runs even if an earlier one throws. */
export class CleanupStack {
	private readonly steps: (() => Promise<void>)[] = []
	private running: Promise<void> | undefined
	private settled = false

	/** With `signals: false` the owner tears down; nothing here reacts to SIGINT or SIGTERM. */
	constructor(o: { signals?: boolean } = {}) {
		if (o.signals === false) return
		hookSignals()
		live.add(this)
	}

	/** Startup may still be finishing a spawn when teardown starts: a late step runs next, or at once if teardown is over. */
	push(step: () => Promise<void>): void {
		if (!this.settled) {
			this.steps.push(step)
			return
		}
		void step().catch((err) => console.warn("a cleanup step pushed after teardown failed", err))
	}

	/** Idempotent; the stack stays visible to the signal handler until every step has settled. */
	run(): Promise<void> {
		this.running ??= (async () => {
			const errors: unknown[] = []
			for (let step = this.steps.pop(); step; step = this.steps.pop()) {
				try {
					await step()
				} catch (err) {
					errors.push(err)
				}
			}
			this.settled = true
			live.delete(this)
			if (errors.length > 0) throw new AggregateError(errors, "cleanup failed")
		})()
		return this.running
	}
}
