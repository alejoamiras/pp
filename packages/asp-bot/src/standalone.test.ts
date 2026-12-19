import { getEventListeners } from "node:events"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { homedir } from "node:os"
import { join } from "node:path"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { aspLeaf, buildLeanImt } from "@pp/bridge-spec"
import type { RootRecord } from "@pp/label-paths"
import { MAX_OBSERVATION_LAG } from "@pp/label-paths"
import { claimRows, PortClaimConflict, releaseNamed } from "@pp/run-isolation/ports"
import { privateKeyToAddress } from "viem/accounts"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { DEFAULT_USER_AGENT, fetchLeaves } from "./asp"
import { NO_BIRTHS } from "./births/reader"
import { fixed } from "./error-text"
import { type Ports, Poster } from "./loop"
import { SnapshotBook } from "./server"
import {
	checkStandaloneConfig,
	loggedStep,
	runStandaloneBot,
	type StandaloneBotConfig,
	scopedLeaves,
	scopedRoot,
	signedSink,
	signerConfigOf,
	trackPosts,
} from "./standalone"
import type { SignedRecord } from "./record-signer"
import { EMPTY_RECORD, recordAfter } from "../test/fake-registry"

vi.mock("@pp/run-isolation/ports", async (load) => {
	const real = await load<typeof import("@pp/run-isolation/ports")>()
	return { ...real, releaseNamed: vi.fn(real.releaseNamed) }
})

const ENTRYPOINT = "0xeb3e3961008952348445513e418ad6f43c23ca9a"
const ASP_KEY = `0x${"5e".repeat(31)}01` as const
const ASP_SIGNER = privateKeyToAddress(ASP_KEY)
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
			let record: RootRecord = { ...EMPTY_RECORD }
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
					record = recordAfter(record, a)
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

		it("signs as the deployment's ASP key, every 300 s and with a 60 s checkpoint lag unless set", () => {
			const c = config({ aspSigner: ASP_SIGNER, aspWindowSec: 900, rollupVersion: 7 })
			expect(signerConfigOf(c, { poster: Fr.random(), aspSigner: ASP_KEY })).toEqual({
				privateKey: ASP_KEY,
				binding: { chainId: 11_155_111n, rollupVersion: 7n, registry: c.deployment.registry },
				cadenceSec: 300n,
				windowSec: 900n,
				inclusionMarginSec: 300n,
				checkpointLagSec: 60n,
			})
			expect(signerConfigOf(config(), { poster: Fr.random() })).toBeNull()
		})

		it("takes an ASP key only beside the deployment's signer it derives, with a window its schedule fits", () => {
			const signing =
				(d: Record<string, unknown>, o: Partial<StandaloneBotConfig> = {}, aspSigner: unknown = ASP_KEY) =>
				() =>
					checkStandaloneConfig(
						{ ...config({ aspSigner: ASP_SIGNER, aspWindowSec: 661, rollupVersion: 1, ...d } as never), ...o },
						{ poster: Fr.random(), ...(aspSigner === null ? {} : { aspSigner: aspSigner as `0x${string}` }) },
					)
			expect(signing({})).not.toThrow()
			expect(
				signing({ aspSigner: ASP_SIGNER.toLowerCase(), rollupVersion: 0 }, { checkpointLagSec: 0, signCadenceSec: 360 }),
			).not.toThrow()
			const refused: [Record<string, unknown>, Partial<StandaloneBotConfig>, unknown, string][] = [
				[
					{ aspWindowSec: 660 },
					{},
					ASP_KEY,
					"deployment.aspWindowSec 660 must exceed signCadenceSec 300 + inclusionMarginSec 300 + checkpointLagSec 60 = 660: " +
						"lower signCadenceSec, inclusionMarginSec or checkpointLagSec, or use a deployment.aspWindowSec above 660",
				],
				[{}, { signCadenceSec: 0 }, ASP_KEY, "signCadenceSec must be"],
				[{}, { signCadenceSec: 1.5 }, ASP_KEY, "signCadenceSec must be"],
				[{}, { checkpointLagSec: -1 }, ASP_KEY, "checkpointLagSec must be"],
				[{ aspWindowSec: 2 ** 32 }, {}, ASP_KEY, "deployment.aspWindowSec must be"],
				[{ aspWindowSec: undefined }, {}, ASP_KEY, "deployment.aspWindowSec is required"],
				[{ rollupVersion: undefined }, {}, ASP_KEY, "deployment.rollupVersion is required"],
				[{ rollupVersion: -1 }, {}, ASP_KEY, "deployment.rollupVersion must be"],
				[{ aspSigner: `${ASP_SIGNER}00` }, {}, ASP_KEY, "deployment.aspSigner must be"],
				[{ aspSigner: undefined }, {}, ASP_KEY, "secrets.aspSigner is required"],
				[{}, {}, null, "secrets.aspSigner is required"],
				[{}, {}, `0x${"5e".repeat(32)}`, "secrets.aspSigner is not the key of"],
				[{}, {}, `0x${"00".repeat(32)}`, "privateKey must be"],
				[{}, {}, ASP_KEY.slice(0, -2), "privateKey must be"],
			]
			for (const [d, o, key, message] of refused) {
				expect(signing(d, o, key), message).toThrow(message)
				const body = typeof key === "string" ? key.slice(2, 18) : ASP_KEY.slice(2, 18)
				expect(() => signing(d, o, key)()).toThrow(expect.objectContaining({ message: expect.not.stringContaining(body) }))
			}
			// Without an ASP key, a window or rollup version given is still range-checked.
			expect(check({}, { aspWindowSec: 0 })).toThrow("deployment.aspWindowSec must be")
			expect(check({}, { rollupVersion: -1 })).toThrow("deployment.rollupVersion must be")
			expect(check({}, { aspWindowSec: 600, rollupVersion: 0 })).not.toThrow()
		})

		it("hands each signed record to onSigned until the abort, and none after", () => {
			const got: SignedRecord[] = []
			const stop = new AbortController()
			const sink = signedSink({ signal: stop.signal, onSigned: (r) => got.push(r) })
			const [a, b] = [{ n: 1 }, { n: 2 }] as unknown as SignedRecord[]
			sink(a!)
			stop.abort()
			sink(b!)
			expect(got).toEqual([a])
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
			const args = {
				sequence: 1n,
				poolRoot: 0n,
				birthRoot: 0n,
				l1Block: 0n,
				rootTime: 0n,
				poolSize: 0n,
				birthSize: 0n,
				keepPrior: 0n,
			}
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
})
