import { afterAll, beforeAll, expect, test } from "bun:test"
import {
	appendFileSync,
	existsSync,
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs"
import { type AddressInfo, createServer } from "node:net"
import { homedir } from "node:os"
import { join } from "node:path"
import {
	claimPort,
	claimRows,
	OwnerHoldsRows,
	PortClaimConflict,
	portOwner,
	portsOwnedBy,
	registeredPorts,
	registryPath,
	releasePorts,
	releaseRows,
	rowsOwnedBy,
} from "./ports.ts"

const parent = join(homedir(), ".cache/pp/run-isolation")
mkdirSync(parent, { recursive: true })
const dir = mkdtempSync(join(parent, "ports-test-"))
const saved = process.env.PP_PORTS_REGISTRY
beforeAll(() => {
	process.env.PP_PORTS_REGISTRY = join(dir, "ports.md")
})
afterAll(() => {
	if (saved === undefined) delete process.env.PP_PORTS_REGISTRY
	else process.env.PP_PORTS_REGISTRY = saved
	rmSync(dir, { recursive: true, force: true })
})

test(
	"release outlasts a dead holder's lock instead of returning with its rows intact",
	async () => {
		const runId = "ports-test-release"
		await claimPort(runId, "pp-env-test")
		expect(rowsOwnedBy(runId)).toBe(1)
		// A holder that died 7 s ago: its lock turns stale 8 s into the wait, so only a wait past the stale threshold frees it.
		const lock = join(dir, "ports.md.lock")
		writeFileSync(lock, "")
		const diedAt = (Date.now() - 7_000) / 1000
		utimesSync(lock, diedAt, diedAt)
		await releasePorts(runId)
		expect(rowsOwnedBy(runId)).toBe(0)
	},
	{ timeout: 30_000 },
)

test("release drops only the rows its run owns, even when a run ID equals another row's service", async () => {
	await claimPort("ports-test-other", "pp-env-anvil")
	await claimPort("pp-env-anvil", "pp-env-test")
	await releasePorts("pp-env-anvil")
	expect(rowsOwnedBy("ports-test-other")).toBe(1)
	await releasePorts("ports-test-other")
})

test("release leaves a row whose owner only contains the run id, and one that names it in another column", async () => {
	const runId = "ports-test-exact"
	await claimRows(`${runId}-pool`, { anvil: 40_001 }, process.pid)
	await claimRows("ports-test-neighbour", { [runId]: 40_002 }, process.pid)
	await claimRows(runId, { anvil: 40_003 }, process.pid)
	expect([portsOwnedBy(runId), portsOwnedBy(`${runId}-pool`)]).toEqual([[40_003], [40_001]])
	expect(await releaseRows(runId)).toBe(true)
	expect([rowsOwnedBy(runId), rowsOwnedBy(`${runId}-pool`), rowsOwnedBy("ports-test-neighbour")]).toEqual([0, 1, 1])
	await releasePorts(`${runId}-pool`)
	await releasePorts("ports-test-neighbour")
})

test("a claim refuses an owner or service a release could not match", async () => {
	for (const [owner, service] of [
		["run ", "anvil"],
		["run", "a|b"],
		["run\nx", "anvil"],
	] as const)
		await expect(claimRows(owner, { [service]: 40_010 }, process.pid)).rejects.toThrow("cannot be a registry cell")
	expect(registeredPorts().has(40_010)).toBe(false)
})

test("a claim writes the rows it checked, though the caller's object changes while it waits for the lock", async () => {
	const lock = join(dir, "ports.md.lock")
	writeFileSync(lock, "held")
	const rows: Record<string, number> = { "pp-env-test": 40_011 }
	const claim = claimRows("ports-test-snapshot", rows, process.pid)
	rows["a|b"] = 40_012
	rmSync(lock)
	await claim
	expect([40_011, 40_012].filter((p) => registeredPorts().has(p))).toEqual([40_011])
	await releasePorts("ports-test-snapshot")
})

test("a write waits for the templates' ports.lock while its owner lives, breaks it once the owner is dead, and removes its own", async () => {
	const lock = join(dir, "ports.lock")
	const owner = Bun.spawn(["sleep", "30"])
	try {
		mkdirSync(lock)
		writeFileSync(join(lock, "owner"), String(owner.pid))
		let settled = false
		const claim = claimPort("ports-test-template", "pp-env-test").finally(() => {
			settled = true
		})
		await Bun.sleep(400)
		expect(settled).toBe(false)
		owner.kill("SIGKILL")
		await owner.exited
		await claim
		expect(existsSync(lock)).toBe(false)
		await releasePorts("ports-test-template")
	} finally {
		owner.kill("SIGKILL")
	}
})

test("a registry reached through a symlinked directory and `..` takes the ports.lock the kernel resolves beside it", async () => {
	const base = mkdtempSync(join(dir, "dotdot-"))
	mkdirSync(join(base, "real/sub"), { recursive: true })
	mkdirSync(join(base, "a"))
	symlinkSync(join(base, "real/sub"), join(base, "a/link"))
	// Held by a live owner where the kernel puts the registry: real/, not a/.
	const lock = join(base, "real/ports.lock")
	mkdirSync(lock)
	writeFileSync(join(lock, "owner"), String(process.pid))
	process.env.PP_PORTS_REGISTRY = `${join(base, "a/link")}/../reg.md`
	try {
		let settled = false
		const claim = claimPort("ports-test-dotdot", "pp-env-test").finally(() => {
			settled = true
		})
		await Bun.sleep(400)
		expect(settled).toBe(false)
		rmSync(lock, { recursive: true })
		await claim
		expect(readFileSync(join(base, "real/reg.md"), "utf8")).toContain("ports-test-dotdot")
	} finally {
		process.env.PP_PORTS_REGISTRY = join(dir, "ports.md")
	}
})

test("a registry whose lock file would be the templates' ports.lock is refused", async () => {
	process.env.PP_PORTS_REGISTRY = join(dir, "ports")
	try {
		await expect(claimPort("ports-test-collide", "pp-env-test")).rejects.toThrow("its lock file would be")
	} finally {
		process.env.PP_PORTS_REGISTRY = join(dir, "ports.md")
	}
})

test("a port's owner is the run whose row lists it, until that run releases it", async () => {
	const port = await claimPort("ports-test-owner", "pp-env-test")
	expect(portOwner(port)).toBe("ports-test-owner")
	await releasePorts("ports-test-owner")
	expect(portOwner(port)).toBeUndefined()
})

test("of two concurrent sole claims by one owner, exactly one is written", async () => {
	const claims = await Promise.allSettled([
		claimPort("ports-test-sole", "a", { sole: true }),
		claimPort("ports-test-sole", "b", { sole: true }),
	])
	expect(claims.filter((c) => c.status === "fulfilled")).toHaveLength(1)
	expect(claims.find((c) => c.status === "rejected")?.reason).toBeInstanceOf(OwnerHoldsRows)
	expect(rowsOwnedBy("ports-test-sole")).toBe(1)
	await releasePorts("ports-test-sole")
})

/** Above the kernel's `PID_MAX_LIMIT` (2^22), so no process has it. */
const DEAD_PID = 2 ** 22 + 1

async function listening(): Promise<{ port: number; close: () => Promise<unknown> }> {
	const srv = createServer()
	await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok))
	return { port: (srv.address() as AddressInfo).port, close: () => new Promise((ok) => srv.close(ok)) }
}

/** `n` distinct loopback ports, free once this returns: all are held open together before any closes. */
async function freePorts(n: number): Promise<number[]> {
	const held = await Promise.all(Array.from({ length: n }, () => listening()))
	await Promise.all(held.map((h) => h.close()))
	return held.map((h) => h.port)
}

test("a dead claimer's row stands without reapDeadHolder: it may reserve its port for a run not started yet", async () => {
	const [port] = (await freePorts(1)) as [number]
	await claimRows("ports-test-reserver", { browser: port }, DEAD_PID)
	await expect(claimRows("ports-test-next", { browser: port }, process.pid)).rejects.toBeInstanceOf(PortClaimConflict)
	await releasePorts("ports-test-reserver")
})

test("reapDeadHolder drops a row only when its holder is gone, its port is free and its service is the claim's", async () => {
	const busy = await listening()
	const reap = { reapDeadHolder: true }
	const [pid1, service, elsewhere, wanted, dead, live, odd] = (await freePorts(7)) as [
		number,
		number,
		number,
		number,
		number,
		number,
		number,
	]
	try {
		// Pid 1 is alive: signal 0 either reaches it or fails with EPERM, and either keeps the row.
		const kept: [owner: string, port: number, service: string, pid: number][] = [
			["ports-test-pid1", pid1, "svc", 1],
			["ports-test-listening", busy.port, "svc", DEAD_PID],
			["ports-test-service", service, "other", DEAD_PID],
		]
		for (const [owner, port, service, pid] of kept) {
			await claimRows(owner, { [service]: port }, pid)
			await expect(claimRows("ports-test-next", { svc: port }, process.pid, reap), owner).rejects.toBeInstanceOf(PortClaimConflict)
			expect(rowsOwnedBy(owner), owner).toBe(1)
			await releasePorts(owner)
		}
		// Only a pid in claimRows' own spelling is trusted: a hand-edited 04194305 would read as dead.
		appendFileSync(registryPath(), `| ${odd} | svc | ports-test-odd | /w | 0${DEAD_PID} | t |\n`)
		await expect(claimRows("ports-test-next", { svc: odd }, process.pid, reap)).rejects.toBeInstanceOf(PortClaimConflict)
		expect(rowsOwnedBy("ports-test-odd")).toBe(1)
		await releasePorts("ports-test-odd")
		// A dead row of the claim's service on a port the claim does not name is not its to drop.
		await claimRows("ports-test-elsewhere", { svc: elsewhere }, DEAD_PID)
		await claimRows("ports-test-next", { svc: wanted }, process.pid, reap)
		expect(rowsOwnedBy("ports-test-elsewhere")).toBe(1)
		await releasePorts("ports-test-elsewhere")
		// A claim refused for another of its ports leaves every row as it was, the dead one it would drop included.
		await claimRows("ports-test-dead", { svc: dead }, DEAD_PID)
		await claimRows("ports-test-live", { web: live }, process.pid)
		await expect(claimRows("ports-test-next", { svc: dead, web: live }, process.pid, reap)).rejects.toBeInstanceOf(PortClaimConflict)
		expect(rowsOwnedBy("ports-test-dead")).toBe(1)
		await claimRows("ports-test-next", { svc: dead }, process.pid, reap)
		expect([portOwner(dead), rowsOwnedBy("ports-test-dead")]).toEqual(["ports-test-next", 0])
	} finally {
		await busy.close()
		await releasePorts("ports-test-live")
		await releasePorts("ports-test-next")
	}
})

const ROW = /^\| \d+ \| [^|]+ \| [^|]+ \| [^|]+ \| \d+ \| [^|]+ \|$/

/** Every line after the header is a whole row, no port is listed twice, and every seed row is there once. */
function intact(text: string, seed: Set<string>): boolean {
	const rows = text
		.split("\n")
		.slice(1)
		.filter((l) => l.length > 0)
	const seeded = rows.filter((l) => l.includes("| ports-test-seed |"))
	return (
		seeded.length === seed.size &&
		seeded.every((l) => seed.has(l)) &&
		rows.every((l) => ROW.test(l)) &&
		new Set(rows.map((l) => l.split("|")[1])).size === rows.length
	)
}

// Node truncates before it writes; Bun writes over the old bytes and truncates after, so its tear shows
// only when a release shortens the file and moves the rows behind the removed ones.
test.each(["bun", "node"])(
	"a reader never sees the registry torn while a %s process rewrites it",
	async (runtime) => {
		const registry = join(dir, `torn-${runtime}.md`)
		const rows = Array.from({ length: 2_000 }, (_, i) => `| ${20_000 + i} | svc | ports-test-seed | /w | 1 | t |`)
		const seed = new Set(rows)
		writeFileSync(registry, `# header\n${rows.join("\n")}\n`)
		const writer = `import { claimRows, releaseRows } from ${JSON.stringify(join(import.meta.dir, "ports.ts"))}
	for (const end = Date.now() + 2_000; Date.now() < end; ) {
		await claimRows("ports-test-x", { svc: 41_001, other: 41_002 }, 1)
		await claimRows("ports-test-y", { svc: 41_003, other: 41_004 }, 1)
		await releaseRows("ports-test-x")
		await releaseRows("ports-test-y")
	}`
		const args = runtime === "node" ? ["node", "--input-type=module", "-e", writer] : ["bun", "-e", writer]
		const child = Bun.spawn(args, { env: { ...process.env, PP_PORTS_REGISTRY: registry }, stderr: "inherit" })
		let rewritten = 0
		let torn = 0
		for (const end = Date.now() + 1_800; Date.now() < end; ) {
			const text = readFileSync(registry, "utf8")
			if (!intact(text, seed)) torn++
			else if (text.includes("| ports-test-x |")) rewritten++
		}
		expect(await child.exited).toBe(0)
		// Reads that saw the writer's rows prove the reads overlapped its rewrites.
		expect({ overlapped: rewritten > 0, torn }).toEqual({ overlapped: true, torn: 0 })
	},
	30_000,
)

test("a rewrite keeps a symlinked registry's link and its file's exact mode, creates a dangling link's file, and leaves no temporary file", async () => {
	const home = mkdtempSync(join(dir, "linked-"))
	writeFileSync(join(home, "shared.md"), "# header\n", { mode: 0o660 })
	chmodSync(join(home, "shared.md"), 0o660)
	symlinkSync("shared.md", join(home, "ports.md"))
	symlinkSync("missing.md", join(home, "dangling.md"))
	// `..` in a link inside a symlinked directory resolves from the directory's real place: b/far.md.
	mkdirSync(join(home, "b/sub"), { recursive: true })
	writeFileSync(join(home, "b/far.md"), "# header\n")
	symlinkSync("../far.md", join(home, "b/sub/ports.md"))
	symlinkSync("b/sub", join(home, "alias"))
	const umask = process.umask(0o077)
	try {
		for (const link of ["ports.md", "dangling.md", "alias/ports.md"]) {
			process.env.PP_PORTS_REGISTRY = join(home, link)
			await claimRows(`ports-test-${link}`, { anvil: 40_020 }, process.pid)
		}
	} finally {
		process.umask(umask)
		process.env.PP_PORTS_REGISTRY = join(dir, "ports.md")
	}
	const mode = (file: string) => statSync(join(home, file)).mode & 0o777
	expect([lstatSync(join(home, "ports.md")).isSymbolicLink(), lstatSync(join(home, "dangling.md")).isSymbolicLink()]).toEqual([
		true,
		true,
	])
	expect([mode("shared.md"), mode("missing.md")]).toEqual([0o660, 0o600])
	expect(readFileSync(join(home, "shared.md"), "utf8")).toContain("| 40020 | anvil | ports-test-ports.md |")
	expect(readFileSync(join(home, "missing.md"), "utf8")).toContain("| 40020 | anvil | ports-test-dangling.md |")
	expect(readFileSync(join(home, "b/far.md"), "utf8")).toContain("| 40020 | anvil | ports-test-alias/ports.md |")
	// Each lock's `.db` stays: the kernel lock lives on it.
	expect(readdirSync(home).sort()).toEqual([
		"alias",
		"b",
		"dangling.md",
		"dangling.md.lock.db",
		"missing.md",
		"ports.md",
		"ports.md.lock.db",
		"shared.md",
	])
	expect(readdirSync(join(home, "b")).sort()).toEqual(["far.md", "sub"])
})
