#!/usr/bin/env bun
/**
 * `bun scripts/with-stack.ts [--experimental] <command>…`: boots one local stack (`bun run demo --keep`, with
 * `--experimental` the experimental generation, its signer front admitting `STACK_X_PAGE_ORIGIN`) in its own
 * process group, runs each command in turn through `bash -c` in a group of its own with only
 * `PP_STACK_MANIFEST` and `PP_STACK_BOOTED=1` added, stops the stack and checks it left nothing behind. Exits with the
 * first failing command's code, 1 when the stack fails to boot or anything leaves residue, 2
 * without a command, and 128 + the signal when SIGINT, SIGTERM or SIGHUP stops it (the running
 * command's group and the stack are stopped first). Give each command as one simple command with no
 * redirection: bash then execs it, and it alone takes the stop's SIGTERM, before anything else in its
 * group (run-isolation's `killGroup`, five seconds). Processes a command leaves behind when it exits
 * are killed and reported. A leading `--` is dropped: Bun keeps one that follows another argument,
 * not one right after the script path. The stack's leader alone gets SIGINT; a member of its group
 * that needs SIGKILL after two minutes, and any group of its own that survives, shows up as residue
 * (a port that still accepts, a registry row).
 */
import { type ChildProcess, spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { connect } from "node:net"
import { constants, homedir } from "node:os"
import { dirname, join } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { registryPath } from "@pp/run-isolation/ports"
import { killGroup, type OwnedChild, own } from "@pp/run-isolation/process"
import { groupAlive, groupGone, groupMembers } from "@pp/run-isolation/process-group"
import { STACK_X_PAGE_ORIGIN } from "./stack-x"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..")
const CACHE = join(homedir(), ".cache", "pp")
const READY_MS = 15 * 60_000
const STOP_MS = 120_000
const GRACE_MS = 5_000
const SETTLE_MS = 3_000
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const
/** Registry owners that belong to a stack run: its own rows and those of the services it starts. */
const OWNER_SUFFIXES = ["", "-pool", "-bot", "-signer"]

/** Test seam: a JSON argv standing in for the boot. No auto-approval: the stack suite approves its own labels. */
const bootArgv = (experimental: boolean): string[] => [
	...(process.env.PP_WITH_STACK_BOOT
		? JSON.parse(process.env.PP_WITH_STACK_BOOT)
		: ["bun", "run", "demo", "--keep", "--no-auto-approve"]),
	...(experimental ? ["--experimental", "--page-origin", STACK_X_PAGE_ORIGIN] : []),
]

type Run = {
	child: ChildProcess
	stack: OwnedChild
	pgid: number
	runId: string
	/** The running command, leader of its own group. */
	command?: OwnedChild
	signal?: NodeJS.Signals
	/** Command groups that outlived their shell, or survived SIGKILL. */
	leaks: string[]
}

/** Resolves with the manifest path; the run id is kept as soon as it prints, so a failed boot is still checked. */
function awaitReady(run: Run): Promise<string> {
	const { promise, resolve, reject } = Promise.withResolvers<string>()
	const timer = setTimeout(() => reject(new Error(`no PP_STACK_MANIFEST within ${READY_MS / 1000} s`)), READY_MS)
	createInterface({ input: run.child.stdout! }).on("line", (line) => {
		console.log(line)
		run.runId ||= line.match(/^\[stack\] run (\S+) pid/)?.[1] ?? ""
		const manifest = line.match(/PP_STACK_MANIFEST=(\S+)$/)?.[1]
		if (manifest) resolve(manifest)
	})
	run.child.once("exit", (code) => reject(new Error(`the stack exited with ${code} before it was ready`)))
	return promise.finally(() => clearTimeout(timer))
}

const portRefuses = (port: number) =>
	new Promise<boolean>((resolve) => {
		const s = connect({ host: "127.0.0.1", port })
		s.once("connect", () => {
			s.destroy()
			resolve(false)
		})
		s.once("error", () => resolve(true))
	})

function portsOwnedBy(runId: string): number[] {
	const registry = registryPath()
	if (!runId || !existsSync(registry)) return []
	const owners = new Set(OWNER_SUFFIXES.map((s) => `${runId}${s}`))
	return readFileSync(registry, "utf8")
		.split("\n")
		.map((l) => l.split("|").map((c) => c.trim()))
		.filter((c) => /^\d+$/.test(c[1] ?? "") && owners.has(c[3] ?? ""))
		.map((c) => Number(c[1]))
}

/** What a stopped stack must not have left: its group, its ports and registry rows, its directories. */
async function residueOf(pgid: number, runId: string, ports: readonly number[]): Promise<string[]> {
	const left = groupAlive(pgid) ? [`process group ${pgid}`] : []
	for (const p of ports) if (!(await portRefuses(p))) left.push(`port ${p} accepts`)
	for (const p of portsOwnedBy(runId)) left.push(`registry row ${p}`)
	for (const d of [join(CACHE, "runs", runId), join(CACHE, "pp-env", "runs", `${runId}-pool`), join(CACHE, "bridge-sandbox", runId)])
		if (existsSync(d)) left.push(`dir ${d}`)
	return left
}

/** A member of the stack's group that needed SIGKILL is residue, as one that outlives the stop would be. */
async function stop(run: Run): Promise<void> {
	const killed: string[] = []
	await killGroup(run.stack, STOP_MS, { signal: "SIGINT", onKilled: (k) => killed.push(...k) })
	if (killed.length > 0) run.leaks.push(`the stack's group needed SIGKILL: ${killed.join("; ")}`)
}

const signalExit = (s: NodeJS.Signals) => 128 + constants.signals[s]

/** Runs one command in its own group; once its shell exits, nothing of that group stays alive. */
async function runCommand(run: Run, command: string, manifest: string): Promise<number> {
	console.log(`[with-stack] ${command}`)
	// bash execs a simple command, so the command itself leads the group and takes the stop first; dash
	// never execs, and would die on it while the command ran on.
	// stdin is closed: a background group that read the terminal would stop on SIGTTIN.
	const child = spawn("bash", ["-c", command], {
		cwd: process.cwd(),
		detached: true,
		stdio: ["ignore", "inherit", "inherit"],
		env: { ...process.env, PP_STACK_MANIFEST: manifest, PP_STACK_BOOTED: "1" },
	})
	const owned = own(child)
	const pgid = child.pid!
	run.command = owned
	const code = await new Promise<number>((resolve) =>
		child.once("exit", (c, signal) => resolve(c ?? (signal ? signalExit(signal as NodeJS.Signals) : 1))),
	)
	run.command = undefined
	if (!run.signal) await settle(run, pgid)
	if (!(await killGroup(owned, GRACE_MS))) run.leaks.push(`command group ${pgid} survived SIGKILL: ${membersOf(pgid)}`)
	return code
}

const membersOf = (pgid: number) =>
	groupMembers(pgid)
		.map((m) => `${m.pid} [${m.state}] ${m.args}`)
		.join("; ") || "members unavailable"

/**
 * Third-party tools leave children that exit asynchronously (a service child that quits on stdin
 * EOF), so a group still populated at shell exit gets a short window. Its members are logged either
 * way, and whatever is left after the window is killed and fails the run.
 */
async function settle(run: Run, pgid: number): Promise<void> {
	if (!groupAlive(pgid)) return
	console.error(`[with-stack] command group ${pgid} at shell exit: ${membersOf(pgid)}`)
	if (await groupGone(pgid, SETTLE_MS)) {
		console.error(`[with-stack] command group ${pgid} emptied within ${SETTLE_MS / 1000} s`)
		return
	}
	run.leaks.push(`command group ${pgid} outlived its shell by ${SETTLE_MS / 1000} s: ${membersOf(pgid)}`)
}

async function runCommands(run: Run, commands: readonly string[], manifest: string): Promise<number> {
	for (const command of commands) {
		const code = run.signal ? 0 : await runCommand(run, command, manifest)
		if (run.signal) return signalExit(run.signal)
		if (code !== 0) return code
	}
	return 0
}

/** The first SIGINT, SIGTERM or SIGHUP stops the running command and ends the wait for the stack. */
function onSignals(run: Run): { interrupted: Promise<never>; dispose: () => void } {
	const { promise, reject } = Promise.withResolvers<never>()
	promise.catch(() => {})
	const handler = (s: NodeJS.Signals) => {
		if (run.signal) return
		run.signal = s
		if (run.command) void killGroup(run.command, GRACE_MS)
		reject(new Error(`received ${s}`))
	}
	for (const s of SIGNALS) process.on(s, handler)
	const dispose = () => {
		for (const s of SIGNALS) process.off(s, handler)
	}
	return { interrupted: promise, dispose }
}

async function main(argv: readonly string[]): Promise<number> {
	const experimental = argv[0] === "--experimental"
	const rest = experimental ? argv.slice(1) : argv
	const commands = rest[0] === "--" ? rest.slice(1) : rest
	if (commands.length === 0) {
		console.error("usage: bun scripts/with-stack.ts [--experimental] <command>…")
		return 2
	}
	// The stack under test is the one this run boots, never one an outer shell attached to.
	const env = { ...process.env, PP_STACK_MANIFEST: undefined }
	const [cmd, ...args] = bootArgv(experimental)
	const child = spawn(cmd!, args, { cwd: ROOT, detached: true, stdio: ["ignore", "pipe", "inherit"], env })
	const run: Run = { child, stack: own(child), pgid: child.pid!, runId: "", leaks: [] }
	const signals = onSignals(run)
	let code = 1
	let ports: number[] = []
	try {
		const manifest = await Promise.race([awaitReady(run), signals.interrupted])
		ports = portsOwnedBy(run.runId)
		code = await runCommands(run, commands, manifest)
	} catch (err) {
		console.error(`[with-stack] ${err instanceof Error ? err.message : String(err)}`)
	} finally {
		if (ports.length === 0) ports = portsOwnedBy(run.runId)
		await stop(run)
		signals.dispose()
	}
	const left = [...run.leaks, ...(run.runId ? await residueOf(run.pgid, run.runId, ports) : [])]
	if (left.length) console.error(`[with-stack] residue: ${left.join("; ")}`)
	if (run.signal) return signalExit(run.signal)
	return left.length && code === 0 ? 1 : code
}

process.exit(await main(process.argv.slice(2)))
