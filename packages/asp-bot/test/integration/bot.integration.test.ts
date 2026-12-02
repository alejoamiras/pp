import { randomBytes } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { connectL2 } from "@pp/bridge-core/sandbox"
import { type Hex, parseAspSnapshot, pathFor, readRootRecord } from "@pp/label-paths"
import { groupAlive } from "@pp/run-isolation/process-group"
import { createPublicClient, http, parseAbi } from "viem"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { type BotConfig, type BotHandle, type BotManifest, startBot } from "../../src/index"
import { approve, deployRegistry } from "./support"

// Run through `bun run test:integration`, which boots the stack and sets PP_STACK_MANIFEST.
const MANIFEST = process.env.PP_STACK_MANIFEST
const RUN = process.env.PP_BOT_INTEGRATION === "1" && MANIFEST !== undefined
const LABELS = [0x5eed01n, 0x5eed02n]
const ABI = parseAbi(["function latestASPRoot() view returns (uint256)"])
const LOGS = join(homedir(), ".cache", "pp", "asp-bot", "logs")
const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc"

type Event = { event: string; [field: string]: unknown }

/** The JSON events in a bot's log, in order; its stderr text is skipped. */
function eventsOf(runId: string): Event[] {
	const path = join(LOGS, `${runId}.log`)
	if (!existsSync(path)) return []
	return readFileSync(path, "utf8")
		.split("\n")
		.flatMap((text) => {
			try {
				const e = JSON.parse(text) as Partial<Event> | null
				return typeof e?.event === "string" ? [e as Event] : []
			} catch {
				return []
			}
		})
}

describe.skipIf(!RUN)("asp-bot against the local stack", () => {
	const stackRunId = `it-${process.pid}-${randomBytes(3).toString("hex")}`
	const runId = `${stackRunId}-bot`
	let manifest: BotManifest
	let registry: Hex
	let bot: BotHandle | undefined

	beforeAll(async () => {
		manifest = JSON.parse(readFileSync(MANIFEST as string, "utf8")) as BotManifest
		for (const label of LABELS) await approve(manifest.pool.aspApiUrl, label)
		registry = await deployRegistry(await connectL2(manifest.aztecNode), stackRunId)
		bot = await startBot({ manifest, registry, tag: "latest", stackRunId, runId, inclusionMarginSec: 60 }, { removeDataOnStop: true })
	})

	afterAll(async () => {
		try {
			await bot?.stop()
		} catch (e) {
			process.exitCode = 1
			throw e
		}
	})

	it("serves the posted snapshot, whose pool root is the L1 root at the posted block", async () => {
		const live = bot as BotHandle
		const res = await fetch(`${live.url}/v1/snapshots/latest`)
		expect(res.headers.get("cache-control")).toBe("no-store")
		const snap = parseAspSnapshot(await res.json())
		const record = await readRootRecord({ aztecNode: manifest.aztecNode, registry })
		expect([snap.sequence, snap.poolRoot, snap.birthRoot]).toEqual([record.sequence, record.poolRoot, record.birthRoot])
		expect(record.sequence).toBe(1n)

		const l1 = createPublicClient({ transport: http(manifest.l1Rpc) })
		const l1Root = await l1.readContract({
			address: manifest.pool.aspRegistry,
			abi: ABI,
			functionName: "latestASPRoot",
			blockNumber: record.l1Block,
		})
		expect(record.poolRoot).toBe(l1Root)
		for (const label of LABELS) expect(pathFor(snap, label)).not.toBeNull()
		expect(pathFor(snap, 0x5eed03n)).toBeNull()
		expect((await fetch(`${live.url}/v1/snapshots/2`)).status).toBe(404)
	})

	it("stop leaves no group member, port row or run directory", async () => {
		const live = bot as BotHandle
		await live.stop()
		expect(groupAlive(live.pgid)).toBe(false)
		expect(readFileSync(join(homedir(), ".agents", "ports.md"), "utf8")).not.toContain(runId)
		expect(existsSync(join(homedir(), ".cache", "pp", "asp-bot", "runs", runId))).toBe(false)
	})

	describe("a start the bot refuses, and an L1 root it cannot read", () => {
		const configOf = (name: string, over: Partial<BotConfig> = {}): BotConfig => ({
			manifest,
			registry,
			tag: "latest",
			stackRunId,
			runId: `${stackRunId}-${name}`,
			inclusionMarginSec: 60,
			...over,
		})
		const withAspRegistry = (aspRegistry: Hex): BotManifest => ({ ...manifest, pool: { ...manifest.pool, aspRegistry } })

		/** The `fatal` event's error of a bot that exits 1 before ready. */
		async function fatalOf(c: BotConfig): Promise<unknown> {
			const log = join(LOGS, `${c.runId}.log`)
			await expect(startBot(c, { removeDataOnStop: true })).rejects.toThrow(`asp-bot exited (1) before ready; log: ${log}`)
			const fatal = eventsOf(c.runId).filter((e) => e.event === "fatal")
			expect(fatal).toHaveLength(1)
			return fatal[0]?.error
		}

		/** The events of a bot started until its log shows `name`, then aborted before ready. */
		async function eventsUntil(c: BotConfig, name: string): Promise<Event[]> {
			const abort = new AbortController()
			let settled = false
			const outcome = startBot(c, { removeDataOnStop: true, signal: abort.signal }).then(
				async (h) => {
					await h.stop()
					return "ready"
				},
				(e: unknown) => e,
			)
			void outcome.finally(() => {
				settled = true
			})
			const deadline = Date.now() + 120_000
			while (!settled && Date.now() < deadline && !eventsOf(c.runId).some((e) => e.event === name))
				await new Promise((r) => setTimeout(r, 500))
			const seen = new Error(`${name} seen`)
			abort.abort(seen)
			expect(await outcome).toBe(seen)
			return eventsOf(c.runId)
		}

		it("exits on a registry address with no instance on the node", async () => {
			const missing = Fr.random().toString()
			expect(await fatalOf(configOf("no-registry", { registry: missing as Hex }))).toBe(`node: no registry at ${missing}`)
		})

		it("exits on a token address with no instance on the node", async () => {
			const missing = Fr.random().toString()
			expect(await fatalOf(configOf("no-token", { tokens: [missing as Hex] }))).toBe(`node: no token at ${missing}`)
		})

		it("exits on a token whose instance runs another class", async () => {
			const id = "0x[0-9a-f]{64}"
			expect(await fatalOf(configOf("other-class", { tokens: [registry] }))).toMatch(
				new RegExp(`^token ${registry} runs class ${id} \\(deployed as ${id}\\), not the labelled token's ${id}$`),
			)
		})

		it("exits on a registry whose instance runs another class, before registering it", async () => {
			// The stack's bridge hub: published on the node, and of another class.
			const other = (manifest as unknown as { bridge: { hub: Hex } }).bridge.hub
			const id = "0x[0-9a-f]{64}"
			expect(await fatalOf(configOf("other-registry", { registry: other as Hex }))).toMatch(
				new RegExp(`^registry ${other} runs class ${id}, not the ASP root registry's ${id}$`),
			)
		})

		it("halts with empty_set on an L1 registry that holds no association set, and posts nothing", async () => {
			const l1 = createPublicClient({ transport: http(manifest.l1Rpc) })
			// The pool's registry is a proxy; its implementation is an ASPRegistry whose own storage nothing wrote.
			const slot = (await l1.getStorageAt({ address: manifest.pool.aspRegistry, slot: IMPLEMENTATION_SLOT })) as Hex
			const empty = `0x${slot.slice(-40)}` as Hex
			const before = await readRootRecord({ aztecNode: manifest.aztecNode, registry })
			const events = await eventsUntil(configOf("empty-set", { manifest: withAspRegistry(empty) }), "empty_set")
			expect(events.find((e) => e.event === "empty_set")).toMatchObject({ l1Block: expect.stringMatching(/^[1-9]\d*$/) })
			expect(events.map((e) => e.event)).not.toContain("tick_failed")
			expect((await readRootRecord({ aztecNode: manifest.aztecNode, registry })).sequence).toBe(before.sequence)
		})

		it("logs any other failure of the L1 root read as a failed tick, not as an empty set", async () => {
			const codeless = `0x${randomBytes(20).toString("hex")}` as Hex
			const events = await eventsUntil(configOf("codeless", { manifest: withAspRegistry(codeless) }), "tick_failed")
			// viem's text names the RPC URL, so the line carries its class alone.
			expect(events.find((e) => e.event === "tick_failed")).toMatchObject({
				step: "aspRootAt",
				error: "client ContractFunctionExecutionError",
			})
			expect(events.map((e) => e.event)).not.toContain("empty_set")
		})
	})
})
