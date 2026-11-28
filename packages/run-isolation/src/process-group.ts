import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const PROC = existsSync("/proc/self/stat")

/** The `/proc` reads this module makes, passed in so a test can script a race the kernel won't schedule on demand. */
export interface ProcFs {
	/** Entry names of a directory; throws once it is gone. */
	readdir(path: string): string[]
	/** A file's text; throws once it is gone. */
	readFile(path: string): string
}

/** The `/proc` reads `pidNamespace` makes: files and symbolic links. */
export interface ProcLinks extends ProcFs {
	/** A symbolic link's target; throws if it is missing. */
	readlink(path: string): string
	exists(path: string): boolean
}

const HOST: ProcLinks = {
	readdir: (path) => readdirSync(path),
	readFile: (path) => readFileSync(path, "utf8"),
	readlink: (path) => readlinkSync(path),
	exists: (path) => existsSync(path),
}

/** Passes over a zombie-only group before membership that never settles reads as a member still forking. */
const SCANS = 8

const signalable = (pgid: number) => {
	try {
		process.kill(-pgid, 0)
		return true
	} catch (err) {
		return (err as NodeJS.ErrnoException).code !== "ESRCH"
	}
}

const exited = (state: string | undefined) => state === undefined || state === "Z" || state === "X"

/** State, parent, process group and start time from a `/proc` stat file, or undefined once it is gone. */
function readStat(path: string, proc: ProcFs): { state?: string; ppid: number; pgrp: number; start?: string } | undefined {
	let stat: string
	try {
		stat = proc.readFile(path)
	} catch {
		return undefined
	}
	// The command name may hold spaces and parentheses; after its last ")" come state (field 3), ppid,
	// pgrp, and later starttime (field 22).
	const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
	return { state: fields[0], ppid: Number(fields[1]), pgrp: Number(fields[2]), start: fields[19] }
}

/**
 * The threads `/proc` lists for `pid`, and whether one has not exited: a leader whose own thread exited
 * reads as a zombie while its other threads still run.
 */
function threadsOf(pid: string, proc: ProcFs): { running: boolean; tids: string[] } {
	let tids: string[]
	try {
		tids = proc.readdir(`/proc/${pid}/task`)
	} catch {
		return { running: false, tids: [] }
	}
	return { running: tids.some((tid) => !exited(readStat(`/proc/${pid}/task/${tid}/stat`, proc)?.state)), tids }
}

/**
 * The start time of `pid` (`/proc` stat field 22, clock ticks since boot) while `/proc` lists it, a
 * zombie included; undefined once it is gone, and always without `/proc`. A pid and its start time name
 * one process under one `pidNamespace` token, since a pid handed out again starts later.
 */
export function startTime(pid: number, proc: ProcFs = HOST): string | undefined {
	return PROC ? readStat(`/proc/${pid}/stat`, proc)?.start : undefined
}

/**
 * Through an ancestor pid namespace's `/proc`, `NSpid` lists this process once per level, so equal numbers
 * at two levels cannot pass for this namespace's own `/proc`.
 */
function procNumbersOwnNamespace(proc: ProcLinks): boolean {
	const pids = /^NSpid:\s+(.+)$/m.exec(proc.readFile("/proc/self/status"))?.[1]?.trim().split(/\s+/)
	return pids?.length === 1 && pids[0] === String(process.pid)
}

/** A `/proc` mounted with `hidepid` hides live processes, so a missing pid there proves nothing. */
function procHidesPids(proc: ProcLinks): boolean {
	// An overmount is listed after the mount it covers, so the last `/proc` line is the one in effect.
	const mount = proc
		.readFile("/proc/self/mountinfo")
		.split("\n")
		.findLast((line) => line.split(" ")[4] === "/proc")
	const options = mount?.split(" - ")[1]?.split(" ")[2] ?? ""
	return options.split(",").some((o) => o.startsWith("hidepid=") && !/^hidepid=(0|off)$/.test(o))
}

/** Whether `/proc` can vouch that a pid it does not list is gone: it numbers this process's own pid
 *  namespace and hides no pid. */
function procVouches(proc: ProcLinks): boolean {
	if (!PROC) return false
	try {
		return procNumbersOwnNamespace(proc) && !procHidesPids(proc)
	} catch {
		return false
	}
}

/**
 * The token under which a pid and its `startTime` name one process: this boot, pid namespace and time
 * namespace (which offsets field 22 for its readers). Undefined when `/proc` cannot vouch that a pid it
 * does not list is gone: no `/proc`, a `/proc` that numbers another pid namespace than this process's,
 * or one mounted with `hidepid`. Another container sharing a directory has another token.
 */
export function pidNamespace(proc: ProcLinks = HOST): string | undefined {
	if (!procVouches(proc)) return undefined
	try {
		const boot = proc.readFile("/proc/sys/kernel/random/boot_id").trim()
		const time = proc.exists("/proc/self/ns/time") ? proc.readlink("/proc/self/ns/time") : ""
		return `${boot}/${proc.readlink("/proc/self/ns/pid")}/${time}`
	} catch {
		return undefined
	}
}

/** Every process in `pgid` with its state and command line (`[]` without `/proc`), for a log line. */
export function groupMembers(pgid: number, proc: ProcFs = HOST): { pid: number; state: string; args: string }[] {
	if (!PROC) return []
	const members: { pid: number; state: string; args: string }[] = []
	for (const pid of proc.readdir("/proc")) {
		if (!/^\d+$/.test(pid)) continue
		const st = readStat(`/proc/${pid}/stat`, proc)
		if (st?.pgrp !== pgid) continue
		let args = ""
		try {
			args = proc.readFile(`/proc/${pid}/cmdline`).replaceAll("\0", " ").trim().slice(0, 200)
		} catch {}
		const state = st.state ?? "?"
		members.push({
			pid: Number(pid),
			state: exited(st.state) && threadsOf(pid, proc).running ? `${state}, threads running` : state,
			args,
		})
	}
	return members
}

/**
 * One pass over `/proc`: whether a member of `pgid` has a thread that has not exited, else the members it
 * listed with their listed threads. A thread that exits is gone before its stat is read, so the listing,
 * not the stats, is what a later pass compares.
 */
function scanGroup(pgid: number, proc: ProcFs, skip?: number): { running: boolean; members: string } {
	const members: string[] = []
	for (const pid of proc.readdir("/proc")) {
		if (!/^\d+$/.test(pid) || Number(pid) === skip) continue
		const st = readStat(`/proc/${pid}/stat`, proc)
		if (st?.pgrp !== pgid) continue
		if (!exited(st.state)) return { running: true, members: "" }
		const threads = threadsOf(pid, proc)
		if (threads.running) return { running: true, members: "" }
		members.push(`${pid}:${threads.tids.sort().join(",")}`)
	}
	return { running: false, members: members.sort().join(" ") }
}

/**
 * Whether some process in `pgid` has a thread that has not exited, read from `/proc`. A pass misses a
 * child forked, or a thread started, after it was listed by a creator that exits before the pass reads
 * it, so a pass that finds only zombies is repeated until two in a row list the same members and threads.
 */
function hasRunningMember(pgid: number, proc: ProcFs, skip?: number): boolean {
	let last: string | undefined
	for (let i = 0; i < SCANS; i++) {
		const { running, members } = scanGroup(pgid, proc, skip)
		if (running) return true
		if (members === last) return false
		last = members
	}
	return true
}

/**
 * Whether a member of the group is still running. Where `/proc` exists, a zombie (exited, but not yet
 * reaped by whatever adopted it, which a slow subreaper can delay) counts as gone unless one of its
 * threads still runs; elsewhere the group counts while the kernel still lets it be signalled. Known
 * limit: a pgid is only an identity while some member, even a zombie, holds it.
 */
export function groupAlive(pgid: number, proc: ProcFs = HOST): boolean {
	return signalable(pgid) && (!PROC || hasRunningMember(pgid, proc))
}

/**
 * Whether a member of `pgid` other than `self` is still running, by `groupAlive`'s rules. Always true
 * when `/proc` cannot vouch for a member it does not list (no `/proc`, another pid namespace's, or
 * `hidepid`): only the kernel's view of the whole group remains, and `self` is in it.
 */
export function othersRunning(pgid: number, self: number, proc: ProcLinks = HOST): boolean {
	return !procVouches(proc) || hasRunningMember(pgid, proc, self)
}

/** Sends `s` to every member of `pgid`; false when the kernel refused it (no such group, or not ours to signal). */
export function signalGroup(pgid: number, s: NodeJS.Signals): boolean {
	try {
		process.kill(-pgid, s)
		return true
	} catch {
		return false
	}
}

/** Resolves once no member of `pgid` is running, or after `ms`; whether the group is gone. */
export async function groupGone(pgid: number, ms: number, proc: ProcFs = HOST): Promise<boolean> {
	for (const end = Date.now() + ms; groupAlive(pgid, proc) && Date.now() < end; ) await sleep(50)
	return !groupAlive(pgid, proc)
}

/** The launcher `spawnWatched` runs as a group's leader: it forwards a stop to its one child, the command. */
export const LAUNCHER = fileURLToPath(new URL("./watch.ts", import.meta.url))

const runs = (pid: number, st: ReturnType<typeof readStat>, proc: ProcFs) =>
	st !== undefined && (!exited(st.state) || threadsOf(String(pid), proc).running)

function runsLauncher(pid: number, proc: ProcFs): boolean {
	try {
		return proc.readFile(`/proc/${pid}/cmdline`).split("\0").includes(LAUNCHER)
	} catch {
		return false
	}
}

/** The running child of `leader` inside `pgid`, by pid and start time. */
function childIn(pgid: number, leader: number, proc: ProcFs): { pid: number; start?: string } | undefined {
	for (const name of proc.readdir("/proc")) {
		if (!/^\d+$/.test(name)) continue
		const st = readStat(`/proc/${name}/stat`, proc)
		if (st?.pgrp === pgid && st.ppid === leader && runs(Number(name), st, proc)) return { pid: Number(name), start: st.start }
	}
	return undefined
}

/**
 * SIGKILLs the command a group's leader (pid = `pgid`) runs: the leader itself through `killLeader`, or a
 * launcher's one child. That child is taken only from a `/proc` that vouches for what it lists, and only
 * while its start time still matches. What it killed, or undefined when nothing could be identified.
 */
export function killCommandOf(pgid: number, killLeader: () => boolean, proc: ProcFs = HOST): string | undefined {
	if (!PROC) return undefined
	if (!runsLauncher(pgid, proc)) return killLeader() ? `leader ${pgid}` : undefined
	if (!procVouches(HOST)) return undefined
	const child = childIn(pgid, pgid, proc)
	if (child?.start === undefined || startTime(child.pid, proc) !== child.start) return undefined
	try {
		process.kill(child.pid, "SIGKILL")
		return `command ${child.pid} under launcher ${pgid}`
	} catch {
		return undefined
	}
}

/** What a stop drives: the process that takes the graceful signal, and the command whose exit frees the group. */
export interface StopHead {
	/** Whether that process still runs. */
	running(): boolean
	/** The graceful signal, to that process alone. */
	signal(s: NodeJS.Signals): void
	/** Resolves once it has exited, or after `ms`. */
	exited(ms: number): Promise<void>
	/** SIGKILLs the command; what it killed, or undefined when the command cannot be identified safely. */
	killCommand(): string | undefined
	/** Whether the pgid still names the group the stop began on. */
	owns(): boolean
}

export interface StopOptions {
	/** The graceful signal for the command (default SIGTERM). What its group gets afterwards is always SIGTERM. */
	signal?: "SIGTERM" | "SIGINT" | "SIGHUP"
	/** Every process the stop had to SIGKILL, one description each. */
	onKilled?: (killed: string[]) => void
}

interface StopRun extends StopOptions {
	/** A member left out of the group's liveness: the launcher stopping its own group. */
	self?: number
}

type Alive = () => boolean

/** The members of `pgid` still running, but `skip`, each as a log line. */
function runningMembers(pgid: number, proc: ProcFs, skip?: number): string[] {
	if (!PROC) return []
	const left: string[] = []
	for (const name of proc.readdir("/proc")) {
		if (!/^\d+$/.test(name) || Number(name) === skip) continue
		const st = readStat(`/proc/${name}/stat`, proc)
		if (st?.pgrp !== pgid || !runs(Number(name), st, proc)) continue
		let args = ""
		try {
			args = proc.readFile(`/proc/${name}/cmdline`).replaceAll("\0", " ").trim().slice(0, 200)
		} catch {}
		left.push(`${name} [${st.state}] ${args}`)
	}
	return left
}

async function until(done: () => boolean, deadline: number): Promise<void> {
	while (!done() && Date.now() < deadline) await sleep(50)
}

/** The command is gone, so no caller is left for its helpers to break: the rest of the group gets SIGTERM. */
async function cleanUp(pgid: number, head: StopHead, alive: Alive, deadline: number): Promise<void> {
	if (!alive() || !head.owns()) return
	signalGroup(pgid, "SIGTERM")
	await until(() => !alive(), deadline)
}

/** Past its grace the command is SIGKILLed first; its group gets SIGTERM only once that exit is confirmed. */
async function overstayed(pgid: number, head: StopHead, alive: Alive, pauseMs: number, o: StopRun): Promise<void> {
	const killed = head.killCommand()
	if (killed === undefined) return
	o.onKilled?.([killed])
	const deadline = Date.now() + pauseMs
	await head.exited(pauseMs)
	if (!head.running()) await cleanUp(pgid, head, alive, deadline)
}

async function runStop(pgid: number, head: StopHead, graceMs: number, o: StopRun, proc: ProcFs): Promise<boolean> {
	const self = o.self
	const alive: Alive = self === undefined ? () => groupAlive(pgid, proc) : () => othersRunning(pgid, self)
	if (!head.running() && !alive()) return true
	const deadline = Date.now() + graceMs
	if (head.running()) head.signal(o.signal ?? "SIGTERM")
	await head.exited(deadline - Date.now())
	if (head.running()) await overstayed(pgid, head, alive, Math.min(1_000, graceMs / 5), o)
	else await cleanUp(pgid, head, alive, deadline)
	let gone = !alive() || !head.owns()
	if (!gone) {
		const left = runningMembers(pgid, proc, self)
		if (left.length > 0) o.onKilled?.(left)
		signalGroup(pgid, "SIGKILL")
		await until(() => !alive(), Date.now() + Math.max(graceMs, KILL_SETTLE_MS))
		gone = !alive()
	}
	// The group stops running before the runtime reports a SIGKILLed head's exit, and a caller reads how it ended next.
	if (head.running()) await head.exited(KILL_SETTLE_MS)
	// The group may have finished going during that wait.
	return (gone || !alive() || !head.owns()) && !head.running()
}

/** SIGKILL's own time to finish, which no grace bounds: the kernel frees a large heap in seconds on a busy host. */
export const KILL_SETTLE_MS = 5_000

const stopping = new Map<number, Promise<boolean>>()

/**
 * The one stop policy for a process group. The graceful signal goes to `head` alone, so the command can
 * finish with helpers in its group before they are signalled: a group signal that reaches a helper first
 * can leave the command blocked on it for good.
 * 1. `head` gets `o.signal` and up to `graceMs` to exit.
 * 2. If it exits, what is left of the group gets SIGTERM, until the same deadline.
 * 3. If it overstays, its command is SIGKILLed, and only once that exit is confirmed does the group get
 *    SIGTERM and up to `min(1 s, graceMs / 5)` more.
 * 4. Whatever still runs is SIGKILLed, and given at least 5 s to finish exiting.
 * Resolves with whether the group is gone, once the head's own exit has been observed (up to 5 s more), so
 * a caller can read how its child ended. A call while one for the same pgid is under way shares it, so
 * the head gets one graceful signal; the first call fixes the deadline and the options.
 */
export function stopGroup(pgid: number, head: StopHead, graceMs: number, o: StopRun = {}, proc: ProcFs = HOST): Promise<boolean> {
	let p = stopping.get(pgid)
	if (!p) {
		p = runStop(pgid, head, graceMs, o, proc).finally(() => stopping.delete(pgid))
		stopping.set(pgid, p)
	}
	return p
}

function exists(pid: number): boolean {
	try {
		process.kill(pid, 0)
		return true
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "EPERM"
	}
}

/**
 * The leader of `pgid` known only by number: pid = `pgid` while it runs in the group with the start time
 * it had when the stop began. Without a `/proc` that vouches, any process holding that pid while the group
 * lives, since the kernel never hands out a pid that names a live group.
 */
function pgidHead(pgid: number, proc: ProcFs): StopHead {
	const trusted = PROC && procVouches(HOST)
	const stat = () => readStat(`/proc/${pgid}/stat`, proc)
	const start = trusted ? stat()?.start : undefined
	const running = () => {
		if (!trusted) return exists(pgid) && signalable(pgid)
		const st = stat()
		return st?.pgrp === pgid && st.start === start && runs(pgid, st, proc)
	}
	const send = (s: NodeJS.Signals) => {
		if (!running()) return false
		try {
			process.kill(pgid, s)
			return true
		} catch {
			return false
		}
	}
	return {
		running,
		signal: (s) => void send(s),
		exited: (ms) => until(() => !running(), Date.now() + ms),
		killCommand: () => killCommandOf(pgid, () => send("SIGKILL"), proc),
		owns: () => !trusted || start === undefined || (stat()?.start ?? start) === start,
	}
}

/**
 * Stops the group `pgid` names with `stopGroup`'s policy, when all a caller has is the number (a record
 * on disk); a caller holding the leader's `ChildProcess` uses `killGroup`. Resolves with whether the group
 * is gone.
 */
export function endGroup(pgid: number, graceMs: number, proc: ProcFs = HOST): Promise<boolean> {
	return stopGroup(pgid, pgidHead(pgid, proc), graceMs, {}, proc)
}
