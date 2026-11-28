import { afterAll, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { killGroup, own, spawnOwned } from "./process.ts"
import { endGroup, groupAlive, groupGone, signalGroup } from "./process-group.ts"

// A group signal that reaches a helper before its command has finished with it can leave the command
// blocked for good (bb.js's sync server). Each case stops a command whose helper judges, when its own
// SIGTERM arrives, whether the command is still alive.

const parentDir = join(homedir(), ".cache/pp/run-isolation")
mkdirSync(parentDir, { recursive: true })
const dir = mkdtempSync(join(parentDir, "stop-order-"))
const groups: number[] = []
const parents: { kill: (s: NodeJS.Signals) => void }[] = []
afterAll(async () => {
	for (const p of parents) p.kill("SIGKILL")
	for (const g of groups) signalGroup(g, "SIGKILL")
	for (const g of groups) await groupGone(g, 5_000)
	rmSync(dir, { recursive: true, force: true })
})

const proc = existsSync("/proc/self/stat") || process.env.CI !== undefined
const TEARDOWN_MS = 2_000

const HELPER = join(dir, "helper.mjs")
writeFileSync(
	HELPER,
	`import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
const log = process.argv[2]
const parent = process.ppid
const parentLives = () => {
	if (process.ppid !== parent) return false
	try {
		const st = readFileSync("/proc/" + parent + "/stat", "utf8")
		return st.slice(st.lastIndexOf(")") + 2)[0] !== "Z"
	} catch {
		return false
	}
}
process.on("SIGTERM", () => {
	appendFileSync(log, parentLives() ? "helper under-live-command\\n" : "helper after-command\\n")
	process.exit(0)
})
writeFileSync(log + ".ready", "")
setInterval(() => {}, 1_000)
`,
)

// "drain" stops its teardown (argv, default TEARDOWN_MS) after its SIGTERM; "ignore" never stops on it.
const COMMAND = join(dir, "command.mjs")
writeFileSync(
	COMMAND,
	`import { spawn } from "node:child_process"
import { appendFileSync } from "node:fs"
const [mode, log, teardown] = process.argv.slice(2)
spawn(process.execPath, [${JSON.stringify(HELPER)}, log], { stdio: "ignore" })
process.on("SIGTERM", () => {
	appendFileSync(log, "command-sigterm\\n")
	if (mode === "ignore") return
	setTimeout(() => {
		appendFileSync(log, "command-exit\\n")
		process.exit(0)
	}, Number(teardown ?? ${TEARDOWN_MS}))
})
setInterval(() => {}, 1_000)
`,
)

// A parent that runs one command in a watched group holding one row, with the launcher grace and the
// command's teardown given, and holds until killed. With "stop" it starts killGroup on the group once the
// helper is ready, without waiting for it.
const PARENT = join(dir, "parent.mjs")
writeFileSync(
	PARENT,
	`import { existsSync, writeFileSync } from "node:fs"
import { claimRows } from ${JSON.stringify(join(import.meta.dir, "ports.ts"))}
import { killGroup, spawnOwned } from ${JSON.stringify(join(import.meta.dir, "process.ts"))}
const [runId, log, then, graceMs, teardown] = process.argv.slice(2)
await claimRows(runId, { "stop-order": 40201 }, process.pid)
const owned = spawnOwned(process.execPath, [${JSON.stringify(COMMAND)}, "drain", log, teardown], log + ".out", { ...process.env }, {
	release: [{ port: 40201, service: "stop-order", owner: runId }],
	graceMs: Number(graceMs),
})
while (!existsSync(log + ".ready")) await new Promise((r) => setTimeout(r, 20))
if (then === "stop") void killGroup(owned, 30_000)
writeFileSync(log + ".pgid", String(owned.child.pid))
setInterval(() => {}, 1_000)
`,
)

async function until<T>(read: () => T | undefined, ms: number): Promise<T> {
	for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) {
		const v = read()
		if (v !== undefined) return v
	}
	throw new Error(`nothing within ${ms} ms`)
}

const lines = (log: string) => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [])
const ready = (log: string) => until(() => (existsSync(`${log}.ready`) ? true : undefined), 20_000)
const logFile = (name: string) => join(dir, `${name}.log`)
const watched = (name: string, mode = "drain") => {
	const log = logFile(name)
	const owned = spawnOwned(process.execPath, [COMMAND, mode, log], `${log}.out`, { ...process.env })
	groups.push(owned.child.pid as number)
	return { log, owned }
}

describe.skipIf(!proc)("the graceful stop reaches a helper only after its command has gone", () => {
	test.concurrent("killGroup on a watched group: the launcher forwards to the command", async () => {
		const { log, owned } = watched("watched")
		await ready(log)
		expect(await killGroup(owned, 10_000)).toBe(true)
		expect(lines(log).sort()).toEqual(["command-exit", "command-sigterm", "helper after-command"])
	}, 30_000)

	test.concurrent("killGroup on a bare group: the command leads it", async () => {
		const log = logFile("bare")
		const owned = own(spawn(process.execPath, [COMMAND, "drain", log], { detached: true, stdio: "ignore" }))
		groups.push(owned.child.pid as number)
		await ready(log)
		expect(await killGroup(owned, 10_000)).toBe(true)
		expect(lines(log).sort()).toEqual(["command-exit", "command-sigterm", "helper after-command"])
	}, 30_000)

	test.concurrent("endGroup on a watched group known only by number", async () => {
		const { log, owned } = watched("by-number")
		await ready(log)
		expect(await endGroup(owned.child.pid as number, 10_000)).toBe(true)
		expect(lines(log).sort()).toEqual(["command-exit", "command-sigterm", "helper after-command"])
	}, 30_000)

	test.concurrent("past its grace the command is SIGKILLed first, and its helper's SIGTERM comes after", async () => {
		const { log, owned } = watched("overstay", "ignore")
		await ready(log)
		const killed: string[] = []
		expect(await killGroup(owned, 1_500, { onKilled: (k) => killed.push(...k) })).toBe(true)
		expect(lines(log).sort()).toEqual(["command-sigterm", "helper after-command"])
		expect(killed).toEqual([expect.stringMatching(/^command \d+ under launcher \d+$/)])
	}, 30_000)

	// "stop": the parent dies 3 s after the command's SIGTERM, and the command takes 6 s; the launcher's 5 s
	// grace counted from that SIGTERM would SIGKILL it at 5 s, counted from the parent's death it has until 8 s.
	const timings = { hold: { graceMs: 5_000, teardown: TEARDOWN_MS, gap: 0 }, stop: { graceMs: 5_000, teardown: 6_000, gap: 3_000 } }
	for (const then of ["hold", "stop"] as const) {
		test.concurrent(then === "hold"
			? "orphaned: the launcher stops the group itself, then frees its row"
			: "orphaned mid-stop: the command gets no second SIGTERM and keeps its full grace", async () => {
			const run = mkdtempSync(join(dir, `orphan-${then}-`))
			const [registry, log] = [join(run, "ports.md"), join(run, "command.log")]
			const runId = `stop-order-${then}-${process.pid}`
			const t = timings[then]
			const p = Bun.spawn([process.execPath, PARENT, runId, log, then, String(t.graceMs), String(t.teardown)], {
				env: { ...process.env, PP_PORTS_REGISTRY: registry },
				stdout: "inherit",
				stderr: "inherit",
			})
			parents.push(p)
			const pgid = Number(await until(() => (existsSync(`${log}.pgid`) ? readFileSync(`${log}.pgid`, "utf8") : undefined), 20_000))
			groups.push(pgid)
			if (then === "stop") await until(() => (lines(log).includes("command-sigterm") ? true : undefined), 10_000)
			await Bun.sleep(t.gap)
			p.kill("SIGKILL")
			await p.exited
			expect(await groupGone(pgid, 20_000)).toBe(true)
			expect(lines(log).sort()).toEqual(["command-exit", "command-sigterm", "helper after-command"])
			const rows = readFileSync(registry, "utf8")
				.split("\n")
				.filter((l) => l.includes(runId))
			expect(rows).toEqual([])
			expect(groupAlive(pgid)).toBe(false)
		}, 40_000)
	}
})
