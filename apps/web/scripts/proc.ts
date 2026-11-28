/**
 * Child processes this package starts and stops by ownership: each one leads its own process group
 * and `stop` signals that group alone, so another agent's servers on the same host are never touched.
 * A group also ends when the process that started it dies, by any death.
 */
import { mkdirSync, mkdtempSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { killGroup, own, spawnWatched } from "@pp/run-isolation/process"

export const APP_ROOT = fileURLToPath(new URL("..", import.meta.url))
const STOP_GRACE_MS = 10_000

export interface Group {
	readonly pid: number
	/** The leader's exit code; `null` when a signal ended it. */
	readonly exited: Promise<number | null>
	/** Everything the group wrote, when started with `capture`. */
	output(): string
	/** SIGTERM to the leader, the rest of the group once it has gone, SIGKILL past the grace; rejects if a member outlives that. */
	stop(): Promise<void>
}

/** Starts `cmd` in this process's working directory. */
export function startGroup(cmd: string, args: string[], o: { env?: NodeJS.ProcessEnv; capture?: boolean } = {}): Group {
	const child = spawnWatched(cmd, args, {
		env: o.env ?? process.env,
		stdio: o.capture ? ["ignore", "pipe", "pipe"] : ["inherit", "inherit", "inherit"],
	})
	const pid = child.pid
	if (pid === undefined) throw new Error(`could not start ${cmd}`)
	const owned = own(child)
	let out = ""
	child.stdout?.on("data", (chunk: Buffer) => {
		out += chunk.toString()
	})
	child.stderr?.on("data", (chunk: Buffer) => {
		out += chunk.toString()
	})
	const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)))
	return {
		pid,
		exited,
		output: () => out,
		async stop() {
			if (!(await killGroup(owned, STOP_GRACE_MS))) throw new Error(`process group ${pid} outlived SIGKILL`)
		},
	}
}

/** `bun run <args>` in the app root, as its own group: how the kit itself runs `vite`. */
export function bunRun(args: string[], o: { env?: NodeJS.ProcessEnv; capture?: boolean } = {}): Group {
	return startGroup(process.execPath, ["run", "--cwd", APP_ROOT, ...args], o)
}

/** A fresh directory under `~/.cache/pp/web/`: real disk, never `/tmp`. */
export function scratchDir(label: string): string {
	const base = join(homedir(), ".cache", "pp", "web")
	mkdirSync(base, { recursive: true })
	return mkdtempSync(join(base, `${label}-`))
}

/** The environment with every `PP_*` variable removed, so a child sees only what a caller adds. */
export function envWithout(prefix = "PP_"): NodeJS.ProcessEnv {
	return Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith(prefix)))
}
