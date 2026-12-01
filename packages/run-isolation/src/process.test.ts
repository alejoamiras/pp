import { afterAll, expect, onTestFinished, test } from "bun:test"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { killGroup, type OwnedChild, own, spawnOwned } from "./process.ts"
import { groupAlive, type ProcFs, type StopHead, signalGroup, stopGroup } from "./process-group.ts"

const parent = join(homedir(), ".cache/pp/run-isolation")
mkdirSync(parent, { recursive: true })
const dir = mkdtempSync(join(parent, "process-test-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const PROCESS_TS = JSON.stringify(join(import.meta.dir, "process.ts"))

async function until(path: string, ms = 10_000): Promise<void> {
	const deadline = Date.now() + ms
	while (!existsSync(path)) {
		if (Date.now() > deadline) throw new Error(`${path} never appeared`)
		await Bun.sleep(20)
	}
}

test("a command that cannot start ends with exit code 127 and says why in its log", async () => {
	const log = join(dir, "missing.log")
	const owned = spawnOwned(join(dir, "no-such-anvil"), [], log, {})
	await owned.exited
	expect(owned.exitReason()).toBe("exit code 127")
	expect(readFileSync(log, "utf8")).toContain(`could not start ${join(dir, "no-such-anvil")}`)
})

test("a signal during stop() waits for the whole teardown, and a repeat does not cut it short", async () => {
	const marks = join(dir, "marks")
	const script = `import { appendFileSync } from "node:fs"
	import { CleanupStack } from ${PROCESS_TS}
	const stack = new CleanupStack()
	for (const name of ["pushed-first", "pushed-last"])
		stack.push(async () => { await Bun.sleep(300); appendFileSync(process.env.MARKS, name + "\\n") })
	void stack.run().catch(() => {})
	console.log("stopping")
	setInterval(() => {}, 1_000)`
	const p = Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "inherit", env: { ...process.env, MARKS: marks } })
	await p.stdout.getReader().read()
	p.kill("SIGTERM")
	await Bun.sleep(100)
	p.kill("SIGTERM")
	await p.exited
	expect(p.signalCode).toBe("SIGTERM")
	expect(readFileSync(marks, "utf8").trim().split("\n")).toEqual(["pushed-last", "pushed-first"])
})

test("a CleanupStack built with signals: false installs no signal handler", async () => {
	const probe = (signals: string) =>
		`import { CleanupStack } from ${PROCESS_TS}
		new CleanupStack(${signals}); console.log(process.listenerCount("SIGINT"), process.listenerCount("SIGTERM"))`
	const run = async (signals: string) => {
		const p = Bun.spawn(["bun", "-e", probe(signals)], { stdout: "pipe", stderr: "inherit" })
		return (await new Response(p.stdout).text()).trim()
	}
	expect(await run("{ signals: false }")).toBe("0 0")
	expect(await run("")).toBe("1 1")
})

test("killGroup ends the members a group keeps after its leader has exited", async () => {
	// An ignored signal stays ignored across exec, so only SIGKILL ends the orphaned sleep, at the grace.
	const ready = join(dir, "orphan-ready")
	const script = `(trap '' TERM; echo > "$READY"; exec sleep 30) & exit 0`
	const owned = spawnOwned("sh", ["-c", script], join(dir, "orphan.log"), { PATH: process.env.PATH ?? "", READY: ready })
	await owned.exited
	await until(ready)
	const pgid = owned.child.pid as number
	try {
		expect(groupAlive(pgid)).toBe(true)
		expect(await killGroup(owned, 1_000)).toBe(true)
		expect(groupAlive(pgid)).toBe(false)
	} finally {
		signalGroup(pgid, "SIGKILL")
	}
})

// Node emits a failed spawn's `error` only after the caller's first microtask; Bun, before it.
const NEVER_STARTED = `import { spawn } from "node:child_process"
import { killGroup, own } from ${PROCESS_TS}
const owned = own(spawn(process.argv[2], [], { detached: true, stdio: "ignore" }))
console.log(await killGroup(owned), owned.exitReason() ?? "unset")`

for (const runtime of ["bun", "node"]) {
	test(`killGroup on a child that never started waits for the reason its spawn failed, under ${runtime}`, async () => {
		const script = join(dir, `never-started-${runtime}.mjs`)
		writeFileSync(script, NEVER_STARTED)
		const p = Bun.spawn([runtime, script, join(dir, "no-such-command")], { stdout: "pipe", stderr: "inherit" })
		expect((await new Response(p.stdout).text()).trim()).toStartWith("true could not start")
	})
}

test("a killGroup that joins a stop already under way still waits for its own child's exit", async () => {
	// The stop under way, started by number, ends at once on an empty group (a sleep this test owns); the
	// joining caller's child reports its exit 300 ms later.
	const sleeper = spawn("sleep", ["30"], { detached: true, stdio: "ignore" })
	const pgid = sleeper.pid as number
	const noMembers: ProcFs = {
		readdir: () => [],
		readFile: () => {
			throw new Error("gone")
		},
	}
	const ended: StopHead = {
		running: () => false,
		signal: () => {},
		exited: async () => {},
		killCommand: () => undefined,
		owns: () => true,
	}
	let reason: string | undefined
	const exited = Bun.sleep(300).then(() => {
		reason = "killed by SIGKILL"
	})
	const late = {
		child: { pid: pgid, kill: () => true },
		exitReason: () => reason,
		hasExited: () => reason !== undefined,
		exited,
	} as unknown as OwnedChild
	try {
		const first = stopGroup(pgid, ended, 50, {}, noMembers)
		expect(await killGroup(late, 50)).toBe(true)
		expect(late.exitReason()).toBe("killed by SIGKILL")
		await first
	} finally {
		sleeper.kill("SIGKILL")
	}
})

test("killGroup calls while one is under way share it, so the leader gets one SIGTERM", async () => {
	const [ready, marks, release] = ["terms-ready", "terms", "terms-release"].map((f) => join(dir, f))
	// The leader counts each SIGTERM and stays up until released, so the second call lands mid-teardown. It
	// is a bare leader, not a launcher, which would forward only the first SIGTERM whatever the stop sent.
	// It gives up after about 30 s, so a runner that dies first leaves nothing behind for long.
	const script = `trap 'echo t >> "$MARKS"' TERM; echo > "$READY"; i=0
	while [ ! -e "$RELEASE" ] && [ "$i" -lt 600 ]; do sleep 0.05; i=$((i + 1)); done`
	const env = { PATH: process.env.PATH ?? "", READY: ready, MARKS: marks, RELEASE: release }
	const owned = own(spawn("sh", ["-c", script], { detached: true, stdio: "ignore", env }))
	onTestFinished(() => {
		if (!owned.hasExited()) signalGroup(owned.child.pid as number, "SIGKILL")
	})
	await until(ready)
	const first = killGroup(owned)
	await until(marks)
	const second = killGroup(owned)
	writeFileSync(release, "")
	expect(await Promise.all([first, second])).toEqual([true, true])
	expect(readFileSync(marks, "utf8").trim().split("\n")).toEqual(["t"])
})
