import { getEventListeners } from "node:events"
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { combineRoots } from "@pp/bridge-spec"
import { aspRecordDigestV1 } from "@pp/bridge-spec/aztec/asp-record"
import type { SignedAspLists } from "@pp/bridge-core/asp-record"
import { portsOwnedBy } from "@pp/run-isolation/ports"
import { groupAlive } from "@pp/run-isolation/process-group"
import { recoverAddress } from "viem"
import { privateKeyToAddress } from "viem/accounts"
import { afterAll, describe, expect, it, onTestFinished, vi } from "vitest"
import { MAX_OBSERVATION_LAG } from "@pp/label-paths"
import { type BotConfig, startBot } from "./handle"
import { line } from "./protocol"

// The real stop always runs; `failNext` only reports it as failed, as when a member outlives SIGKILL.
// `throwNext` rejects before any signal, as a transient /proc read error (EMFILE) can.
const seam = vi.hoisted(() => ({ failNext: false, throwNext: false, lockedNext: false }))
// `lockedNext` reports the next default release as the registry's lock never coming free.
vi.mock("@pp/run-isolation/ports", async (original) => {
	const real = await original<typeof import("@pp/run-isolation/ports")>()
	return {
		...real,
		releaseRows: async (...a: Parameters<typeof real.releaseRows>) => {
			if (!seam.lockedNext) return real.releaseRows(...a)
			seam.lockedNext = false
			return false
		},
	}
})
vi.mock("@pp/run-isolation/process", async (original) => {
	const real = await original<typeof import("@pp/run-isolation/process")>()
	return {
		...real,
		killGroup: async (...a: Parameters<typeof real.killGroup>) => {
			if (seam.throwNext) {
				seam.throwNext = false
				throw Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" })
			}
			const gone = await real.killGroup(...a)
			if (!seam.failNext) return gone
			seam.failNext = false
			return false
		},
	}
})

const FAKE = fileURLToPath(new URL("../test/fake-child.ts", import.meta.url))
const CACHE_LOGS = join(homedir(), ".cache", "pp", "asp-bot", "logs")
const runIds: string[] = []

function config(tag: string): BotConfig {
	const runId = `asp-bot-unit-${process.pid}-${tag}`
	runIds.push(runId)
	return {
		manifest: {
			l1Rpc: "http://127.0.0.1:1",
			aztecNode: "http://127.0.0.1:2",
			pool: { aspRegistry: "0x01", aspApiUrl: "http://127.0.0.1:3" },
		},
		registry: "0x02",
		tag: "latest",
		stackRunId: "stack",
		runId,
		dataDir: join(homedir(), ".cache", "pp", "asp-bot", "unit", runId),
		inclusionMarginSec: 144,
	}
}

afterAll(() => {
	for (const id of runIds) for (const ext of ["log", "holder"]) rmSync(join(CACHE_LOGS, `${id}.${ext}`), { force: true })
})

// A spawned child loads the bridge-core sandbox on a cold transpiler cache: about 2 s alone, past 5 s on a loaded host.
const SPAWNING = { timeout: 20_000 }

describe("startBot", SPAWNING, () => {
	it("has the child claim its port in the registry the parent releases from, an override included", async () => {
		const c = config("registry")
		const scratch = join(homedir(), ".cache", "pp", "asp-bot", "unit", `${c.runId}-registry`)
		mkdirSync(scratch, { recursive: true })
		const saved = { registry: process.env.PP_PORTS_REGISTRY, home: process.env.HOME }
		process.env.PP_PORTS_REGISTRY = join(scratch, "ports.md")
		// A child that misses the override falls back under this HOME, never to the host's registry.
		process.env.HOME = join(scratch, "home")
		const port = 45_678
		let bot: Awaited<ReturnType<typeof startBot>> | undefined
		try {
			// No env file: a dotenv in the working directory must not supply the variable under test.
			bot = await startBot(c, {
				command: [process.execPath, "--no-env-file", FAKE, "claims", String(port)],
				killAfterMs: 300,
				removeDataOnStop: true,
			})
			expect([bot.url, portsOwnedBy(c.runId)]).toEqual([`http://127.0.0.1:${port}`, [port]])
			// The child dies on SIGTERM with its row still listed, so only the parent's release can clear it.
			await bot.stop()
			expect(portsOwnedBy(c.runId)).toEqual([])
			expect(existsSync(join(scratch, "home", ".agents", "ports.md"))).toBe(false)
		} finally {
			try {
				await bot?.stop()
			} finally {
				for (const [key, value] of [
					["PP_PORTS_REGISTRY", saved.registry],
					["HOME", saved.home],
				] as const) {
					if (value === undefined) delete process.env[key]
					else process.env[key] = value
				}
				rmSync(scratch, { recursive: true, force: true })
			}
		}
	})

	it("resolves on ready, answers post-now both ways, and stops the whole group", async () => {
		const c = config("ok")
		const released: string[] = []
		const bot = await startBot(c, {
			command: [process.execPath, FAKE, "stubborn"],
			killAfterMs: 300,
			removeDataOnStop: true,
			releasePorts: async (id) => {
				released.push(id)
			},
		})
		expect(bot.poster).toBe("0x0b")
		expect(await bot.postNow()).toEqual({
			sequence: 5n,
			root: combineRoots(11n, 0n),
			poolRoot: 11n,
			birthRoot: 0n,
			l1Block: 30n,
			rootTime: 1150n,
			priorRoot: combineRoots(10n, 0n),
			poolSize: 2n,
			birthSize: 0n,
		})
		await expect(bot.postNow()).rejects.toThrow("no_newer_block")
		expect(groupAlive(bot.pgid)).toBe(true)

		await Promise.all([bot.stop(), bot.stop()])
		expect(groupAlive(bot.pgid)).toBe(false)
		await expect(bot.postNow()).rejects.toThrow("asp-bot stopped")
		expect(released).toEqual([c.runId])
		expect(existsSync(c.dataDir as string)).toBe(false)
	})

	it("keeps the rows and store when its group outlives the stop, and a later stop tries again", async () => {
		const c = config("retry")
		const released: string[] = []
		const bot = await startBot(c, {
			command: [process.execPath, FAKE, "stubborn"],
			killAfterMs: 300,
			removeDataOnStop: true,
			releasePorts: async (id) => {
				released.push(id)
			},
		})
		seam.failNext = true
		await expect(bot.stop()).rejects.toThrow("outlived SIGKILL")
		expect(released).toEqual([])
		expect(existsSync(c.dataDir as string)).toBe(true)
		await bot.stop()
		expect(released).toEqual([c.runId])
		expect(existsSync(c.dataDir as string)).toBe(false)
	})

	it("retries a stop whose group stop threw, and cleans up then", async () => {
		const c = config("throw")
		const released: string[] = []
		const bot = await startBot(c, {
			command: [process.execPath, FAKE, "stubborn"],
			killAfterMs: 300,
			releasePorts: async (id) => {
				released.push(id)
			},
		})
		seam.throwNext = true
		await expect(bot.stop()).rejects.toThrow("EMFILE")
		expect(released).toEqual([])
		await bot.stop()
		expect(released).toEqual([c.runId])
		expect(groupAlive(bot.pgid)).toBe(false)
	})

	it("never releases twice: a stop that failed after the release keeps its rejection", async () => {
		// A later bot may hold rows under the same run id by then; a second release would drop them.
		const c = config("once")
		let releases = 0
		const bot = await startBot(c, {
			command: [process.execPath, FAKE, "stubborn"],
			killAfterMs: 300,
			releasePorts: async () => {
				releases++
				throw new Error("registry stayed locked")
			},
		})
		await expect(bot.stop()).rejects.toThrow("registry stayed locked")
		await expect(bot.stop()).rejects.toThrow("registry stayed locked")
		expect(releases).toBe(1)
	})

	it("cleans up a child that exits before ready, or one still starting when the signal aborts", async () => {
		for (const [tag, command, abort, reason] of [
			["die", [process.execPath, FAKE, "die"], false, "before ready"],
			["abort", [process.execPath, "-e", "setInterval(() => {}, 1000)"], true, "boot aborted"],
		] as const) {
			const c = config(tag)
			const released: string[] = []
			const controller = new AbortController()
			const start = startBot(c, {
				command: [...command],
				removeDataOnStop: true,
				signal: controller.signal,
				releasePorts: async (id) => {
					released.push(id)
				},
			})
			if (abort) setTimeout(() => controller.abort(new Error("boot aborted")), 200)
			await expect(start, tag).rejects.toThrow(reason)
			expect(released, tag).toEqual([c.runId])
			expect(existsSync(c.dataDir as string), tag).toBe(false)
		}
		const c = config("pre-aborted")
		const start = startBot(c, { signal: AbortSignal.abort(new Error("already aborted")), command: [process.execPath, FAKE, "ok"] })
		await expect(start).rejects.toThrow("already aborted")
		expect(existsSync(c.dataDir as string), "rejected before the data dir is made").toBe(false)
	})
})

/** A child printing `ready` for `c`, then running `rest` (JavaScript); it never reads its stdin. */
const child = (c: BotConfig, rest: string) => [
	process.execPath,
	"-e",
	`process.stdout.write(${JSON.stringify(line({ event: "ready", url: "http://127.0.0.1:1", port: 1, poster: "0x0b", birthIntake: "0x0c", runId: c.runId }))});${rest}`,
]
const releaseNone = async () => {}
// A throwaway key from a public seed, for these tests only.
const ASP_KEY = "0x5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed0002"

describe("startBot, edges", SPAWNING, () => {
	it("refuses a run id equal to the stack's and an inclusion margin outside [0, MAX_OBSERVATION_LAG)", async () => {
		const c = config("refused")
		const command = [process.execPath, FAKE, "ok"]
		await expect(startBot({ ...c, runId: c.stackRunId }, { command })).rejects.toThrow("runId must differ")
		for (const m of [-1, 0.5, Number(MAX_OBSERVATION_LAG)])
			await expect(startBot({ ...c, inclusionMarginSec: m }, { command }), String(m)).rejects.toThrow("inclusionMarginSec must be")
		for (const m of [0, Number(MAX_OBSERVATION_LAG) - 1]) {
			const bot = await startBot(
				{ ...config(`margin-${m}`), inclusionMarginSec: m },
				{ command, removeDataOnStop: true, releasePorts: releaseNone },
			)
			await bot.stop()
		}
	})

	it("refuses an ASP schedule that leaves no time; hands onSigned each signed record, logging a line that does not parse and a throw, and none once stopping", async () => {
		const asp = { privateKey: ASP_KEY, windowSec: 900, chainId: 31337, rollupVersion: 1 } as const
		const c = { ...config("signs"), registry: `0x${"0a".repeat(31)}01` as const, asp }
		const command = [process.execPath, FAKE, "signs"]
		// 300 s of cadence, the margin's 144 and 60 of lag leave nothing of 504.
		await expect(startBot({ ...c, asp: { ...asp, windowSec: 504 } }, { command })).rejects.toThrow("asp.windowSec 504 must exceed")
		const got: SignedAspLists[] = []
		const bot = await startBot(c, {
			command,
			removeDataOnStop: true,
			releasePorts: releaseNone,
			onSigned: (r) => {
				got.push(r)
				if (got.length === 1) throw new Error("the sink is full")
			},
		})
		onTestFinished(() => bot.stop())
		await vi.waitFor(() => expect(got).toHaveLength(2), { timeout: 5_000 })
		// The first was signed before the registry's first post, at its sequence 0.
		expect(got.map((r) => r.signed.record.sequence)).toEqual([0n, 1n])
		// The child signs once more as its stdin closes, and `stop` reads that line before it resolves.
		await bot.stop()
		expect(got).toHaveLength(2)
		const binding = { chainId: 31337n, rollupVersion: 1n, registry: c.registry }
		for (const { signed } of got)
			expect(
				await recoverAddress({ hash: aspRecordDigestV1(binding, signed.record, signed.signedAt), signature: signed.signature }),
			).toBe(privateKeyToAddress(ASP_KEY))
		const log = readFileSync(join(CACHE_LOGS, `${c.runId}.log`), "utf8")
		expect(log).toContain("[asp-bot] signed line refused: client ValidityRequestError")
		expect(log).toContain("[asp-bot] onSigned threw: client Error")
		// The line refused, the two delivered and the one signed while stopping all reached the parent.
		expect(log.match(/"event":"signed"/g)).toHaveLength(4)
	})

	it("times out a child that never says ready, and a post-now nobody answers; a stop fails the one still pending", async () => {
		const quiet = config("never-ready")
		await expect(
			startBot(quiet, {
				command: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
				readyTimeoutMs: 300,
				removeDataOnStop: true,
				releasePorts: releaseNone,
			}),
		).rejects.toThrow("not ready after 300 ms")
		const c = config("deaf")
		const bot = await startBot(c, {
			command: child(c, "setInterval(() => {}, 1000)"),
			removeDataOnStop: true,
			releasePorts: releaseNone,
		})
		await expect(bot.postNow(200)).rejects.toThrow("timeout")
		const posting = bot.postNow(60_000)
		// Handled from the start: it rejects at the stop, before the assertion below awaits it.
		posting.catch(() => {})
		await bot.stop()
		await expect(posting).rejects.toThrow("asp-bot stopped")
	})

	it("stops a child that dies while a post-now line is still buffered for its stdin, raising nothing", async () => {
		const c = config("buffered")
		const bot = await startBot(c, {
			command: child(c, "setInterval(() => {}, 1000)"),
			removeDataOnStop: true,
			releasePorts: releaseNone,
		})
		onTestFinished(() => bot.stop())
		const uncaught: unknown[] = []
		const record = (e: unknown) => uncaught.push(e)
		process.on("uncaughtException", record)
		try {
			const posting = bot.postNow(60_000)
			// Handled from the start: it rejects at the stop, before the assertion below awaits it.
			posting.catch(() => {})
			const stopped = bot.stop()
			// stop() has ended stdin and sent SIGTERM; this thread waits for the child to die before the line's flush.
			const hold = new Int32Array(new SharedArrayBuffer(4))
			const deadline = Date.now() + 5_000
			while (groupAlive(bot.pgid) && Date.now() < deadline) Atomics.wait(hold, 0, 0, 10)
			await stopped
			await expect(posting).rejects.toThrow("asp-bot stopped")
			await new Promise((r) => setTimeout(r, 50))
		} finally {
			process.off("uncaughtException", record)
		}
		expect(uncaught).toEqual([])
		expect(readFileSync(join(CACHE_LOGS, `${c.runId}.log`), "utf8")).toContain("[asp-bot] stdin: EPIPE")
	})

	it("rejects post-now at once after the child exits, and ignores a reply nobody asked for", async () => {
		const c = config("exits")
		const stray = JSON.stringify(line({ event: "post-now", id: 999, ok: false, reason: "x" }))
		const bot = await startBot(c, {
			command: child(c, `process.stdout.write(${stray}); setTimeout(() => process.exit(0), 300)`),
			removeDataOnStop: true,
			releasePorts: releaseNone,
		})
		await vi.waitFor(() => expect(groupAlive(bot.pgid)).toBe(false), { timeout: 5_000 })
		await expect(bot.postNow(5_000)).rejects.toThrow("asp-bot exited (0)")
		await bot.stop()
	})

	it("names the exit code or the signal of a child that dies before ready or after, and leaves no listener on the caller's signal", async () => {
		for (const [tag, body, named] of [
			["exit-3", "process.exit(3)", "exited (3) before ready"],
			["killed-early", "process.kill(process.pid, 'SIGKILL')", "exited (SIGKILL) before ready"],
		] as const)
			await expect(
				startBot(config(tag), { command: [process.execPath, "-e", body], removeDataOnStop: true, releasePorts: releaseNone }),
				tag,
			).rejects.toThrow(named)
		const c = config("killed-late")
		const signal = new AbortController().signal
		const bot = await startBot(c, {
			command: child(c, "setTimeout(() => process.kill(process.pid, 'SIGKILL'), 300)"),
			signal,
			removeDataOnStop: true,
			releasePorts: releaseNone,
		})
		expect(getEventListeners(signal, "abort")).toHaveLength(0)
		await vi.waitFor(() => expect(groupAlive(bot.pgid)).toBe(false), { timeout: 5_000 })
		await expect(bot.postNow(5_000)).rejects.toThrow("asp-bot exited (SIGKILL)")
		await bot.stop()
	})

	it("logs stdout after the child closes stderr, stops a child deaf to SIGTERM by closing its stdin, and takes a data dir already gone", async () => {
		const c = config("stdin-stop")
		const bot = await startBot(c, {
			command: child(
				c,
				`process.on("SIGTERM", () => {}); require("node:fs").closeSync(2); setTimeout(() => process.stdout.write("after-stderr\\n"), 200); process.stdin.on("end", () => process.exit(0)); process.stdin.resume()`,
			),
			killAfterMs: 10_000,
			removeDataOnStop: true,
			releasePorts: releaseNone,
		})
		const log = join(homedir(), ".cache", "pp", "asp-bot", "logs", `${c.runId}.log`)
		// A cold child start under parallel workers can take seconds before the 200 ms write.
		await vi.waitFor(() => expect(readFileSync(log, "utf8")).toContain("after-stderr"), { timeout: 10_000 })
		rmSync(c.dataDir as string, { recursive: true, force: true })
		const t0 = Date.now()
		await bot.stop()
		expect(Date.now() - t0).toBeLessThan(5_000)
	}, 30_000)

	// A process outside the group can keep the child's output open after the group has gone, and write to it later. The
	// holder learns the child has gone from its own stdin, which the child holds, so no start-up time falls in the bound.
	// Once "held", it writes a tick every 50 ms until a write finds no reader, so the bound cuts the log and the report
	// shows the parent's end closed; it gives up after 10 s, which only a parent that keeps its end open reaches.
	it.each([
		{ stream: "stdout", held: false },
		{ stream: "stdout", held: true },
		{ stream: "stderr", held: false },
		{ stream: "stderr", held: true },
	])(
		"logs the child's $stream until a process outside the group closes it, or for OUTPUT_DRAIN_MS while it holds it (held: $held), then closes the parent's end",
		async ({ stream, held }) => {
			const c = config(`drain-${stream}-${held}`)
			const report = join(CACHE_LOGS, `${c.runId}.holder`)
			const fd = stream === "stdout" ? 1 : 2
			const ticks = `const until = Date.now() + ${held ? 10_000 : 0}; const step = () => { let r; try { if (Date.now() < until) { w("tick"); return setTimeout(step, 50) } w("bye"); r = "read" } catch (e) { r = e.code } fs.writeFileSync(${JSON.stringify(report)}, r) }`
			const holder = `const fs = require("node:fs"); const w = (s) => fs.writeSync(${fd}, s + "\\n"); w("holding"); process.stdin.on("end", () => setTimeout(() => { w("late"); ${ticks}; step() }, 300)); process.stdin.resume()`
			const stdio = stream === "stdout" ? ["pipe", "inherit", "ignore"] : ["pipe", "ignore", "inherit"]
			const spawnHolder = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(holder)}], { detached: true, stdio: ${JSON.stringify(stdio)} }).unref()`
			const bot = await startBot(c, {
				command: child(c, `${spawnHolder}; setInterval(() => {}, 1000)`),
				removeDataOnStop: true,
				releasePorts: releaseNone,
			})
			// The holder waits on the child, so a stop on failure ends both.
			onTestFinished(() => bot.stop())
			const logPath = join(CACHE_LOGS, `${c.runId}.log`)
			await vi.waitFor(() => expect(readFileSync(logPath, "utf8")).toContain("holding"), { timeout: 10_000 })
			await bot.stop()
			const log = readFileSync(logPath, "utf8")
			expect(log.split("\n").filter((l) => l === "late" || l === "bye")).toEqual(held ? ["late"] : ["late", "bye"])
			expect(log.includes("the log ends here")).toBe(held)
			await vi.waitFor(() => expect(readFileSync(report, "utf8")).toBe(held ? "EPIPE" : "read"), { timeout: 12_000 })
		},
	)

	it("hands the child an empty PATH and the account's home when the caller's environment has neither", async () => {
		const c = config("bare-env")
		const saved = { PATH: process.env.PATH, HOME: process.env.HOME }
		delete process.env.PATH
		delete process.env.HOME
		const home = homedir()
		try {
			const bot = await startBot(c, {
				command: child(
					c,
					`console.log(JSON.stringify({ env: [process.env.PATH ?? null, process.env.HOME ?? null] })); setInterval(() => {}, 1000)`,
				),
				removeDataOnStop: true,
				releasePorts: releaseNone,
			})
			const log = join(CACHE_LOGS, `${c.runId}.log`)
			await vi.waitFor(() => expect(readFileSync(log, "utf8")).toContain('{"env":'), { timeout: 10_000 })
			const seen = readFileSync(log, "utf8")
				.split("\n")
				.find((l) => l.startsWith('{"env":'))
			await bot.stop()
			expect(JSON.parse(seen ?? "{}").env).toEqual(["", home])
		} finally {
			Object.assign(process.env, saved)
		}
	}, 30_000)

	it("keeps the data dir unless asked, logs the child's stdout and stderr, and kills past killAfterMs", async () => {
		const c = config("kept")
		const bot = await startBot(c, {
			command: child(
				c,
				`process.on("SIGTERM", () => {}); process.stdout.write("to-stdout\\n"); process.stderr.write("to-stderr\\n"); setInterval(() => {}, 1000)`,
			),
			killAfterMs: 300,
			releasePorts: releaseNone,
		})
		await vi.waitFor(
			() => expect(readFileSync(join(homedir(), ".cache", "pp", "asp-bot", "logs", `${c.runId}.log`), "utf8")).toContain("to-stderr"),
			{ timeout: 10_000 },
		)
		const t0 = Date.now()
		await bot.stop()
		expect(Date.now() - t0).toBeLessThan(15_000)
		expect(existsSync(c.dataDir as string)).toBe(true)
		rmSync(c.dataDir as string, { recursive: true, force: true })
		const log = readFileSync(join(homedir(), ".cache", "pp", "asp-bot", "logs", `${c.runId}.log`), "utf8")
		expect([log.includes("to-stdout"), log.includes("to-stderr")]).toEqual([true, true])
	}, 30_000)

	it("defaults the data dir under the cache, and reports a release whose registry stayed locked", async () => {
		const { dataDir: _, ...c } = config("default-dir")
		const bot = await startBot(c, { command: [process.execPath, FAKE, "ok"], removeDataOnStop: true })
		const dir = join(homedir(), ".cache", "pp", "asp-bot", "runs", c.runId)
		expect(existsSync(dir)).toBe(true)
		seam.lockedNext = true
		// The store stays with the rows, as after any failed release.
		await expect(bot.stop()).rejects.toThrow("stayed locked")
		expect(existsSync(dir)).toBe(true)
		rmSync(dir, { recursive: true, force: true })
	})

	it("rejects a command that cannot start, waiting on no output", async () => {
		const c = config("no-binary")
		await expect(
			startBot(c, { command: ["/nonexistent/asp-bot-binary"], removeDataOnStop: true, releasePorts: releaseNone }),
		).rejects.toThrow()
		expect(readFileSync(join(CACHE_LOGS, `${c.runId}.log`), "utf8")).not.toContain("the log ends here")
	})
})
