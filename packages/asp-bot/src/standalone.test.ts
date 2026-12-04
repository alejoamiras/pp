import { getEventListeners } from "node:events"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { homedir } from "node:os"
import { join } from "node:path"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { aspLeaf, buildLeanImt, combineRoots } from "@pp/bridge-spec"
import type { RootRecord } from "@pp/label-paths"
import { MAX_OBSERVATION_LAG } from "@pp/label-paths"
import { claimRows, PortClaimConflict, releaseNamed } from "@pp/run-isolation/ports"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { DEFAULT_USER_AGENT, fetchLeaves } from "./asp"
import { NO_BIRTHS } from "./births/reader"
import { fixed } from "./error-text"
import { type Ports, Poster } from "./loop"
import { SnapshotBook } from "./server"
import {
	checkStandaloneConfig,
	loggedStep,
	loop,
	runStandaloneBot,
	type StandaloneBotConfig,
	scopedLeaves,
	scopedRoot,
	trackPosts,
} from "./standalone"

vi.mock("@pp/run-isolation/ports", async (load) => {
	const real = await load<typeof import("@pp/run-isolation/ports")>()
	return { ...real, releaseNamed: vi.fn(real.releaseNamed) }
})

const ENTRYPOINT = "0xeb3e3961008952348445513e418ad6f43c23ca9a"
const LEAVES = [aspLeaf(11n), aspLeaf(22n), aspLeaf(33n)]

/** Answers 404 unless the query names the pool. */
async function stubAsp() {
	const queries: Record<string, string>[] = []
	const agents: (string | undefined)[] = []
	const paths: string[] = []
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://stub")
		const q = Object.fromEntries(url.searchParams)
		queries.push(q)
		agents.push(req.headers["user-agent"])
		paths.push(url.pathname)
		const body =
			url.pathname === "/association-set/leaves"
				? { leaves: LEAVES.map(String) }
				: url.pathname === "/association-set/root"
					? { root: String(buildLeanImt(LEAVES).root) }
					: null
		if (!body || q.chainId !== "11155111" || q.entrypoint !== ENTRYPOINT)
			return res.writeHead(404).end(`No enabled pool found for chainId ${q.chainId}`)
		res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body))
	})
	await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok))
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	return { url, queries, agents, paths, close: () => new Promise<void>((ok) => server.close(() => ok())) }
}

const config = (o: Partial<StandaloneBotConfig["deployment"]> & { port?: number; runId?: string } = {}): StandaloneBotConfig => ({
	deployment: {
		l1Rpc: "http://127.0.0.1:9",
		aztecNode: "http://127.0.0.1:9",
		aspApiUrl: "http://127.0.0.1:9",
		aspRegistry: "0x35d29efdcf067599ab4a53cf40229477f0b1ca9c",
		entrypoint: ENTRYPOINT,
		chainId: 11155111,
		registry: `0x${"01".repeat(32)}`,
		tokens: [],
		...o,
	},
	runId: o.runId ?? `standalone-test-${process.pid}`,
	port: o.port ?? 43_210,
	inclusionMarginSec: 300,
	postTimeoutSec: 600,
})

describe("the standalone bot", () => {
	it("sends the pool's chainId and entrypoint, and posts a leaf set whose root is the chain's", async () => {
		const asp = await stubAsp()
		try {
			await expect(fetchLeaves(asp.url)).rejects.toThrow("HTTP 404")
			let record: RootRecord = {
				sequence: 0n,
				poolRoot: 0n,
				birthRoot: 0n,
				l1Block: 0n,
				rootTime: 0n,
				root: 0n,
				poolSize: 0n,
				birthSize: 0n,
			}
			const ports: Ports = {
				tip: async () => ({ number: 10, hash: "0x01", time: 1_000n, checkpoint: { number: 1, hash: "0x01" } }),
				record: async () => record,
				poster: async () => 0xb07n,
				selectL1: async () => ({ number: 10n, hash: "0x0a", timestamp: 900n }),
				l1PublishBlock: async () => 10n,
				aspRootAt: async () => buildLeanImt(LEAVES).root,
				aspRoot: scopedRoot(config({ aspApiUrl: asp.url }).deployment),
				aspLeaves: scopedLeaves(config({ aspApiUrl: asp.url }).deployment),
				birthLeaves: async () => ({ leaves: [], counts: NO_BIRTHS }),
				post: async (a, sent) => {
					sent()
					record = { ...a, root: combineRoots(a.poolRoot, a.birthRoot) }
					return { inclusionTime: 1_072n }
				},
				log: () => {},
			}
			const tick = await new Poster(ports, new SnapshotBook(), { self: 0xb07n, inclusionMarginSec: 300n }).tick()
			expect(tick.post).toBe(true)
			expect(record.poolRoot).toBe(buildLeanImt(LEAVES).root)
			// The root first, then the leaves its root is not the held set's; both scoped, both the bot's.
			expect(asp.paths.slice(-2)).toEqual(["/association-set/root", "/association-set/leaves"])
			expect(asp.queries.slice(-2)).toEqual(Array(2).fill({ chainId: "11155111", entrypoint: ENTRYPOINT }))
			expect(asp.agents.slice(-2)).toEqual([DEFAULT_USER_AGENT, DEFAULT_USER_AGENT])
			await scopedLeaves(config({ aspApiUrl: asp.url }).deployment, "pp-aztec-bridge-bot/9 (b)")()
			expect(asp.agents.slice(-2)).toEqual([DEFAULT_USER_AGENT, "pp-aztec-bridge-bot/9 (b)"])
		} finally {
			await asp.close()
		}
	})

	describe("before it touches a network", () => {
		const parent = join(homedir(), ".cache/pp/asp-bot")
		let dir: string
		const saved = process.env.PP_PORTS_REGISTRY
		const port = { first: 0, sibling: 0, shared: 0, full: 0, dead: 0, quiet: 0, locked: 0, real: 0 }
		beforeAll(async () => {
			mkdirSync(parent, { recursive: true })
			dir = mkdtempSync(join(parent, "standalone-test-"))
			process.env.PP_PORTS_REGISTRY = join(dir, "ports.md")
			// Held open together, then closed: distinct, and free when the tests bind them.
			const held = await Promise.all(
				(Object.keys(port) as (keyof typeof port)[]).map(
					(k) =>
						new Promise<[keyof typeof port, ReturnType<typeof createServer>]>((ok) => {
							const s = createServer()
							s.listen(0, "127.0.0.1", () => ok([k, s]))
						}),
				),
			)
			for (const [k, s] of held) port[k] = (s.address() as AddressInfo).port
			await Promise.all(held.map(([, s]) => new Promise((ok) => s.close(ok))))
		})
		afterAll(() => {
			if (saved === undefined) delete process.env.PP_PORTS_REGISTRY
			else process.env.PP_PORTS_REGISTRY = saved
			rmSync(dir, { recursive: true, force: true })
		})

		it("refuses a port another run holds, and claims nothing of its own", async () => {
			await claimRows("first-bot", { "asp-bot": port.first }, process.pid)
			const signal = new AbortController().signal
			const before = process.listeners("SIGTERM")
			await expect(
				runStandaloneBot(config({ port: port.first, runId: "second-bot" }), { poster: Fr.random() }, { signal }),
			).rejects.toBeInstanceOf(PortClaimConflict)
			expect(readFileSync(join(dir, "ports.md"), "utf8")).not.toContain("second-bot")
			// The caller owns the signals: the bot's teardown hooks no SIGTERM handler of its own.
			expect(process.listeners("SIGTERM")).toEqual(before)
		})

		/**
		 * Aborts at the check after the server binds, before the wallet starts. `thrown` keeps what an abort
		 * listener throws: under Bun that ends the process at the end of the tick, before any teardown.
		 */
		const abortAfterServe = () => {
			const listeners: (() => void)[] = []
			const thrown: unknown[] = []
			const fireOnce = () => {
				for (const l of listeners.splice(0)) {
					try {
						l()
					} catch (e) {
						thrown.push(e)
					}
				}
			}
			let checks = 0
			const signal = {
				get aborted() {
					return checks >= 2
				},
				throwIfAborted() {
					if (++checks < 2) return
					fireOnce()
					throw new DOMException("aborted", "AbortError")
				},
				addEventListener: (_: string, l: () => void) => listeners.push(l),
			} as unknown as AbortSignal
			return { signal, thrown }
		}

		it("resolves on an abort between stages, releasing its own row and no sibling's under the same run", async () => {
			await claimRows("shared-run", { sibling: port.sibling }, process.pid)
			const lines: { event: string; step?: unknown; at?: unknown; ms?: unknown; settled?: unknown; postInFlight?: unknown }[] = []
			const log = (event: string, fields: Record<string, unknown>) => lines.push({ event, ...fields })
			const started = performance.now()
			await expect(
				runStandaloneBot(
					config({ port: port.shared, runId: "shared-run" }),
					{ poster: Fr.random() },
					{ signal: abortAfterServe().signal, log },
				),
			).resolves.toBeUndefined()
			const elapsed = performance.now() - started
			const rows = readFileSync(join(dir, "ports.md"), "utf8")
			expect(rows).toContain(`| ${port.sibling} | sibling | shared-run |`)
			expect(rows).not.toContain(`| ${port.shared} |`)
			// The wallet never started, so the teardown begins at the drain, which has no step to wait for.
			expect(lines.map((l) => l.step ?? l.event)).toEqual([
				"teardown_signal",
				"drain",
				"server_close",
				"store_remove",
				"port_release",
				"teardown_done",
			])
			expect(lines[0]?.postInFlight).toBe(false)
			expect(lines[0]).not.toHaveProperty("postMs")
			expect(lines[1]?.settled).toBe(true)
			for (const l of lines) {
				expect(Date.parse(String(l.at)), l.event).toBeGreaterThan(0)
				// Each line's time is elapsed time, so none exceeds the whole run's.
				if (l.event !== "teardown_signal") expect(l.ms, l.event).toSatisfy((ms: number) => ms >= 0 && ms <= elapsed + 1)
			}
		})

		it("leaves no listener on a real signal it was aborted through", async () => {
			const controller = new AbortController()
			const signal = controller.signal
			const check = signal.throwIfAborted.bind(signal)
			let checks = 0
			signal.throwIfAborted = () => {
				if (++checks === 2) controller.abort(new DOMException("aborted", "AbortError"))
				check()
			}
			await runStandaloneBot(
				config({ port: port.real, runId: "real-signal-bot" }),
				{ poster: Fr.random() },
				{ signal, log: () => {} },
			)
			expect(getEventListeners(signal, "abort")).toHaveLength(0)
		})

		it("writes its lines as JSON on stderr when given no logger", async () => {
			const writes: string[] = []
			const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => writes.push(String(chunk)) > 0)
			try {
				await runStandaloneBot(
					config({ port: port.quiet, runId: "quiet-bot" }),
					{ poster: Fr.random() },
					{ signal: abortAfterServe().signal },
				)
			} finally {
				spy.mockRestore()
			}
			const lines = writes.filter((w) => w.includes("teardown")).map((w) => JSON.parse(w) as { event: string })
			expect(lines.map((l) => l.event)).toEqual([
				"teardown_signal",
				...Array.from({ length: 4 }, () => "teardown_step"),
				"teardown_done",
			])
		})

		it("rejects when its port row cannot be released, naming the port", async () => {
			vi.mocked(releaseNamed).mockResolvedValueOnce(false)
			const e = await runStandaloneBot(
				config({ port: port.locked, runId: "locked-bot" }),
				{ poster: Fr.random() },
				{ signal: abortAfterServe().signal, log: () => {} },
			).catch((x: unknown) => x)
			expect((e as AggregateError).errors.map((x: Error) => x.message)).toEqual([
				`the port registry stayed locked; ${port.locked} is still listed for locked-bot`,
			])
		})

		const check =
			(o: Partial<StandaloneBotConfig>, d: Record<string, unknown> = {}) =>
			() =>
				checkStandaloneConfig({ ...config(d as never), ...o }, { poster: Fr.random() })
		const max = Number(MAX_OBSERVATION_LAG)

		it.each([
			["inclusionMarginSec", [0, max - 1], [-1, 0.5, max, Number.NaN]],
			["postTimeoutSec", [1], [0, -1, 1.5]],
			["port", [1, 65_535], [0, 65_536, 1.5]],
			["listCadenceSec", [0, 900], [-1, 901, 1.5]],
			["readConcurrency", [1, 32], [0, 33, 1.5]],
			["tickWarnSec", [1, 1_799], [0, 1_800, 1.5]],
			["pendingStallTicks", [1, 1_000], [0, 1_001, 1.5]],
		] as const)("refuses a %s out of range, and takes each bound", (key, taken, refused) => {
			for (const v of taken) expect(check({ [key]: v })).not.toThrow()
			for (const v of refused) expect(check({ [key]: v }), String(v)).toThrow(`${key} must be`)
		})

		it("takes chain id 1, and refuses an entrypoint with a prefix or given as an array", () => {
			expect(check({}, { chainId: 1 })).not.toThrow()
			for (const entrypoint of [`a${ENTRYPOINT}`, [ENTRYPOINT]]) expect(check({}, { entrypoint })).toThrow("entrypoint")
		})

		it("takes over the row a dead bot left on a free port", async () => {
			// Above the kernel's PID_MAX_LIMIT (2^22), so no process has it.
			await claimRows("dead-bot", { "asp-bot": port.dead }, 2 ** 22 + 1)
			await expect(
				runStandaloneBot(
					config({ port: port.dead, runId: "next-bot" }),
					{ poster: Fr.random() },
					{ signal: abortAfterServe().signal },
				),
			).resolves.toBeUndefined()
			expect(readFileSync(join(dir, "ports.md"), "utf8")).not.toContain(`| ${port.dead} |`)
		})

		it("tears down the same under a logger that throws on every line", async () => {
			const log = () => {
				throw new Error("no space left on device")
			}
			const { signal, thrown } = abortAfterServe()
			await expect(
				runStandaloneBot(config({ port: port.full, runId: "full-disk" }), { poster: Fr.random() }, { signal, log }),
			).resolves.toBeUndefined()
			expect(thrown).toEqual([])
			expect(readFileSync(join(dir, "ports.md"), "utf8")).not.toContain(`| ${port.full} |`)
		})

		it.each([
			["an intake secret without tokens", {}, { intake: Fr.random() }],
			["tokens without an intake secret", { tokens: [`0x${"02".repeat(32)}` as const] }, {}],
		])("refuses %s", async (_, deployment, secrets) => {
			const signal = new AbortController().signal
			await expect(runStandaloneBot(config(deployment), { poster: Fr.random(), ...secrets }, { signal })).rejects.toBeInstanceOf(
				RangeError,
			)
		})

		it("names the bot and the pool in every ASP request, or refuses the config before any", () => {
			const check =
				(o: Record<string, unknown>, d: Record<string, unknown> = {}) =>
				() =>
					checkStandaloneConfig({ ...config(d as never), ...o } as StandaloneBotConfig, { poster: Fr.random() })
			for (const userAgent of [undefined, "pp-aztec-bridge-bot", "pp-aztec-bridge-bot/0.1.0 (instance a)"])
				expect(check({ userAgent })).not.toThrow()
			for (const userAgent of [
				true,
				"curl/8",
				" pp-aztec-bridge-bot",
				"pp-aztec-bridge-bot-extra",
				"pp-aztec-bridge-bot\r\nx: y",
				`pp-aztec-bridge-bot/${"a".repeat(110)}`,
			])
				expect(check({ userAgent })).toThrow("userAgent must be")
			for (const chainId of [0, 1.5, "11155111"]) expect(check({}, { chainId })).toThrow("chainId")
			for (const entrypoint of ["0x01", `${ENTRYPOINT}00`, 5]) expect(check({}, { entrypoint })).toThrow("entrypoint")
		})
	})

	describe("the teardown log", () => {
		it("knows a post is in flight from its start until it settles, either way", async () => {
			let settle = (_: boolean) => {}
			const post: Ports["post"] = (_, sent) =>
				new Promise((ok, fail) => {
					sent()
					settle = (passes) => (passes ? ok({ inclusionTime: 1n }) : fail(new Error("reverted")))
				})
			const { ports, postingSince } = trackPosts({ post } as Ports)
			const args = { sequence: 1n, poolRoot: 0n, birthRoot: 0n, l1Block: 0n, rootTime: 0n, root: 0n, poolSize: 0n, birthSize: 0n }
			for (const passes of [true, false]) {
				expect(postingSince()).toBeUndefined()
				let sent = 0
				const posted = ports.post(args, () => sent++)
				expect([postingSince() !== undefined && postingSince()! > 0, sent]).toEqual([true, 1])
				settle(passes)
				await (passes ? expect(posted).resolves.toEqual({ inclusionTime: 1n }) : expect(posted).rejects.toThrow("reverted"))
				expect([postingSince(), sent]).toEqual([undefined, 1])
			}
		})

		it("logs a step that throws with its error, and still throws", async () => {
			const lines: Record<string, unknown>[] = []
			const step = loggedStep(
				(event, fields) => lines.push({ event, ...fields }),
				"port_release",
				async () => {
					throw fixed(new Error("the port registry stayed locked"))
				},
			)
			await expect(step()).rejects.toThrow("the port registry stayed locked")
			expect(lines).toEqual([
				expect.objectContaining({ event: "teardown_step", step: "port_release", error: "the port registry stayed locked" }),
			])
			const thrown = loggedStep(
				(event, fields) => lines.push({ event, ...fields }),
				"drain",
				() => Promise.reject("gone"),
			)
			await expect(thrown()).rejects.toBe("gone")
			expect(lines[1]).toMatchObject({ step: "drain", error: "a rejection that is not an Error" })
			const client = loggedStep(
				(event, fields) => lines.push({ event, ...fields }),
				"wallet_stop",
				() => Promise.reject(new Error("Error fetching from host https://node.example/v1?key=secret")),
			)
			await expect(client()).rejects.toThrow("node.example")
			expect(lines[2]).toMatchObject({ step: "wallet_stop", error: "client Error" })
		})

		it("lets no logger that throws change a step's outcome", async () => {
			const log = () => {
				throw new Error("no space left on device")
			}
			await expect(loggedStep(log, "store_remove", async () => undefined)()).resolves.toBeUndefined()
			const failing = loggedStep(log, "port_release", async () => {
				throw new Error("the port registry stayed locked")
			})
			await expect(failing()).rejects.toThrow("the port registry stayed locked")
		})
	})

	describe("the step loop", () => {
		/** Bun's own collector: a full, synchronous collection. */
		const collect = () => (globalThis as unknown as { Bun: { gc(sync: boolean): void } }).Bun.gc(true)

		it("keeps nothing a past step resolved to, holds one listener, and an abort ends a step that never settles", async () => {
			const n = 200
			const results: WeakRef<object>[] = []
			let reached = () => {}
			const atN = new Promise<void>((r) => (reached = r))
			const runner = {
				step: async () => {
					const result = {}
					results.push(new WeakRef(result))
					if (results.length < n) return result
					reached()
					return new Promise<never>(() => {})
				},
			}
			const controller = new AbortController()
			const running = loop(runner, controller.signal, {}, 0)
			await atN
			await new Promise((r) => setTimeout(r, 0))
			collect()
			// A conservative stack scan may pin a stray few; the shared-promise loop kept all 198.
			const kept = results.slice(0, n - 2).filter((r) => r.deref() !== undefined).length
			const listening = getEventListeners(controller.signal, "abort").length
			controller.abort()
			await running
			expect([kept <= 5, listening, getEventListeners(controller.signal, "abort").length]).toEqual([true, 1, 0])
		})

		it("ends on a step that aborts the signal itself and rejects, leaving that rejection handled", async () => {
			const unhandled: unknown[] = []
			const note = (e: unknown) => unhandled.push(e)
			process.on("unhandledRejection", note)
			try {
				const controller = new AbortController()
				const step = () => {
					controller.abort()
					return Promise.reject(new Error("the wallet stopped"))
				}
				await expect(loop({ step }, controller.signal, {}, 0)).resolves.toBeUndefined()
				await new Promise((r) => setTimeout(r, 10))
				expect([unhandled, getEventListeners(controller.signal, "abort").length]).toEqual([[], 0])
			} finally {
				process.off("unhandledRejection", note)
			}
		})
	})
})
