import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { createInterface, type Interface } from "node:readline"
import { fileURLToPath } from "node:url"
import { TxHash } from "@aztec-labs/aztec.js/tx"
import { parseSignedAspLists, verifiedAspRecord } from "@pp/bridge-core/asp-record"
import { connectL2, LOCAL_ASP, LOCAL_ASP_KEY } from "@pp/bridge-core/sandbox"
import { type Hex, parseAspSnapshot, pathFor, readRootRecord } from "@pp/label-paths"
import { claimPort, registryPath, releaseRows } from "@pp/run-isolation/ports"
import { beforeAll, describe, expect, it, onTestFinished } from "vitest"
import { actorAddressOf, botSecret } from "../../src/accounts"
import type { StandaloneBotConfig } from "../../src/standalone"
import { approve, deployRegistry, recordRpc } from "./support"

// Run through `bun run test:integration`, which boots the stack and sets PP_STACK_MANIFEST.
const MANIFEST = process.env.PP_STACK_MANIFEST
const RUN = process.env.PP_BOT_INTEGRATION === "1" && MANIFEST !== undefined
const DRIVER = fileURLToPath(new URL("./standalone-driver.ts", import.meta.url))
const READY_TIMEOUT_MS = 840_000
const STOPPED_LINE_MS = 10_000

type Manifest = {
	l1Rpc: string
	aztecNode: string
	chainId: number
	pool: { aspRegistry: Hex; entrypoint: Hex; aspApiUrl: string }
	bridge?: { token: Hex }
}
type Ready = { url: string; post: { sequence: string; txHash: Hex; l2Block: number } }

/** A port free in the host registry and on loopback now, released for the bot to claim itself. */
async function freePort(): Promise<number> {
	const probe = `standalone-probe-${process.pid}`
	const port = await claimPort(probe, "probe")
	await releaseRows(probe)
	return port
}

/** The child's first `ready` line, or a rejection carrying its stderr when it exits or times out first. */
function readyOf(child: ReturnType<typeof spawn>, lines: Interface, stderr: string[]): Promise<Ready> {
	return new Promise((ok, fail) => {
		const timer = setTimeout(() => fail(new Error(`no ready line in ${READY_TIMEOUT_MS} ms:\n${stderr.join("")}`)), READY_TIMEOUT_MS)
		lines.on("line", (text) => {
			const e = JSON.parse(text) as { event: string } & Ready
			if (e.event !== "ready") return
			clearTimeout(timer)
			ok(e)
		})
		child.once("exit", (code) => {
			clearTimeout(timer)
			fail(new Error(`driver exited (${code}) before ready:\n${stderr.join("")}`))
		})
	})
}

const configOf = (m: Manifest, registry: Hex, runId: string, port: number, tokens: Hex[] = []): StandaloneBotConfig => ({
	deployment: {
		l1Rpc: m.l1Rpc,
		aztecNode: m.aztecNode,
		aspApiUrl: m.pool.aspApiUrl,
		aspRegistry: m.pool.aspRegistry,
		entrypoint: m.pool.entrypoint,
		chainId: m.chainId,
		registry,
		tokens,
	},
	runId,
	port,
	inclusionMarginSec: 300,
	postTimeoutSec: 600,
})

/** Runs the driver to its exit, sending SIGTERM past `ms`; resolves with its exit code and stderr. */
function exitOf(config: StandaloneBotConfig, secrets: { poster: Hex; intake?: Hex }, ms = 300_000) {
	const stderr: string[] = []
	const child = spawn(process.execPath, [DRIVER], {
		stdio: ["ignore", "ignore", "pipe"],
		env: { ...process.env, PP_STANDALONE_TEST: JSON.stringify({ config, ...secrets }) },
	})
	child.stderr?.on("data", (b: Buffer) => stderr.push(b.toString()))
	const timer = setTimeout(() => child.kill("SIGTERM"), ms)
	return new Promise<{ code: number | null; stderr: string }>((ok) =>
		child.once("close", (code) => {
			clearTimeout(timer)
			ok({ code, stderr: stderr.join("") })
		}),
	)
}

const storesOf = (pid: number) => readdirSync("/dev/shm").filter((n) => n.startsWith("pp-aspbot-") && n.includes(`-${pid}-`))

/** Runs the driver until the test ends; `exited` settles with its exit code, and `signed` counts its `signed` lines. */
function startDriver(config: StandaloneBotConfig, secrets: { poster: Hex; aspSigner?: Hex }) {
	const stderr: string[] = []
	const child = spawn(process.execPath, [DRIVER], {
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...process.env, PP_STANDALONE_TEST: JSON.stringify({ config, ...secrets }) },
	})
	child.stderr?.on("data", (b: Buffer) => stderr.push(b.toString()))
	const lines = createInterface({ input: child.stdout as NodeJS.ReadableStream })
	let signed = 0
	let markStopped = () => {}
	const stopped = new Promise<void>((ok) => (markStopped = ok))
	lines.on("line", (text) => {
		const { event } = JSON.parse(text) as { event: string }
		if (event === "signed") signed++
		if (event === "stopped") markStopped()
	})
	const exited = new Promise<number | null>((ok) => child.once("exit", (code) => ok(code)))
	const stop = () => {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM")
		return exited
	}
	// A timed-out or failed case can reach its hooks before its own `finally`; the bot must not outlive it.
	onTestFinished(async () => void (await stop()))
	// The driver writes `stopped` after every `signed` line and before it exits 0, so read the count only after an exit 0.
	const signedCount = async () => {
		let timer: ReturnType<typeof setTimeout> | undefined
		const late = new Promise<never>((_, fail) => {
			timer = setTimeout(() => fail(new Error(`no stopped line ${STOPPED_LINE_MS} ms after exit`)), STOPPED_LINE_MS)
		})
		try {
			await Promise.race([stopped, late])
		} finally {
			clearTimeout(timer)
		}
		return signed
	}
	return { child, lines, stderr, exited, stop, signed: signedCount }
}

/** At `ready`: the bot holds its port row, and its own post is the registry's record, checkpointed and served with `label` listed. */
async function expectOwnPostServed(
	m: Manifest,
	l2: Awaited<ReturnType<typeof connectL2>>,
	registry: Hex,
	config: StandaloneBotConfig,
	ready: Ready,
	label: bigint,
) {
	expect(ready.url).toBe(`http://127.0.0.1:${config.port}`)
	expect(readFileSync(registryPath(), "utf8")).toContain(`| ${config.port} | asp-bot | ${config.runId} |`)
	const record = await readRootRecord({ aztecNode: m.aztecNode, registry })
	expect(record.sequence).toBe(BigInt(ready.post.sequence))
	const receipt = await l2.node.getTxReceipt(TxHash.fromString(ready.post.txHash))
	expect(Number(receipt.blockNumber)).toBe(ready.post.l2Block)
	expect(Number(await l2.node.getBlockNumber("checkpointed" as never))).toBeGreaterThanOrEqual(ready.post.l2Block)
	const res = await fetch(`${ready.url}/v1/snapshots/latest`)
	expect(res.status).toBe(200)
	const snap = parseAspSnapshot(await res.json())
	expect([snap.sequence, snap.poolRoot, snap.birthRoot]).toEqual([record.sequence, record.poolRoot, record.birthRoot])
	expect(pathFor(snap, label)).not.toBeNull()
	return record
}

/** After SIGTERM: exit 0, no port row for `runId` and no store of `pid`'s. */
async function expectStoppedClean(pid: number, exited: Promise<number | null>, runId: string) {
	expect(await exited).toBe(0)
	expect(readFileSync(registryPath(), "utf8")).not.toContain(runId)
	expect(storesOf(pid)).toEqual([])
}

describe.skipIf(!RUN)("the standalone bot against the local stack", () => {
	it("posts with keys given as values, serves its signed record, reports its own checkpointed post, and stops on a signal leaving no port row or store", async () => {
		const m = JSON.parse(readFileSync(MANIFEST as string, "utf8")) as Manifest
		const stackRunId = `it-standalone-${process.pid}-${randomBytes(3).toString("hex")}`
		const runId = `${stackRunId}-bot`
		const label = 0x5eed11n
		await approve(m.pool.aspApiUrl, label)
		const l2 = await connectL2(m.aztecNode)
		const registry = await deployRegistry(l2, stackRunId)
		const l1 = await recordRpc(`${stackRunId}-l1`, m.l1Rpc)
		onTestFinished(() => l1.close())
		const { rollupVersion } = await l2.node.getNodeInfo()
		const base = configOf({ ...m, l1Rpc: l1.url }, registry, runId, await freePort())
		const asp = { aspSigner: LOCAL_ASP.aspSigner, aspWindowSec: LOCAL_ASP.aspWindowSec, rollupVersion }
		const config = { ...base, deployment: { ...base.deployment, ...asp } }
		const secrets = { poster: botSecret("poster", stackRunId), aspSigner: LOCAL_ASP_KEY }
		const { child, lines, stderr, exited, stop, signed } = startDriver(config, secrets)
		try {
			const ready = await readyOf(child, lines, stderr)
			const record = await expectOwnPostServed(m, l2, registry, config, ready, label)
			let served: Response | undefined
			const servedStatus = async () => {
				served = await fetch(`${ready.url}/v1/records/latest`, { redirect: "error" })
				return served.status
			}
			await expect.poll(servedStatus, { timeout: 120_000, interval: 2_000 }).toBe(200)
			const x = parseSignedAspLists(await (served as Response).json())
			// Read after the body: the bot signs at the checkpointed tip, never later than this block.
			const tip = await l2.node.getBlockData("latest")
			if (!tip) throw new Error("node: no latest block")
			const binding = { chainId: BigInt(m.chainId), rollupVersion: BigInt(rollupVersion), registry }
			const trust = { signer: LOCAL_ASP.aspSigner, windowSec: BigInt(LOCAL_ASP.aspWindowSec), binding, marginSec: 300n }
			const checked = verifiedAspRecord(x, trust, tip.header.globalVariables.timestamp)
			expect(checked.liveness.record.root).toBe(record.root)
			expect(pathFor(checked.snapshot, label)).not.toBeNull()
			expect(storesOf(child.pid as number)).toHaveLength(1)
		} finally {
			void stop()
		}
		await expectStoppedClean(child.pid as number, exited, runId)
		expect(await signed()).toBeGreaterThan(0)
		// Block selection starts at `latest`, never at a finality tag.
		const tags = l1.calls
			.filter((c) => c.method === "eth_getBlockByNumber")
			.map((c) => c.params?.[0])
			.filter((t) => typeof t === "string" && !t.startsWith("0x"))
		expect(tags.length).toBeGreaterThan(0)
		expect(new Set(tags)).toEqual(new Set(["latest"]))
	})

	it("runs with the poster secret alone, as a bot without the ASP key: posts and serves its snapshot, signs no record and serves none, and stops on a signal leaving no port row or store", async () => {
		const m = JSON.parse(readFileSync(MANIFEST as string, "utf8")) as Manifest
		const stackRunId = `it-standalone-keyless-${process.pid}-${randomBytes(3).toString("hex")}`
		const runId = `${stackRunId}-bot`
		const label = 0x5eed12n
		await approve(m.pool.aspApiUrl, label)
		const l2 = await connectL2(m.aztecNode)
		const registry = await deployRegistry(l2, stackRunId)
		const config = configOf(m, registry, runId, await freePort())
		const { child, lines, stderr, exited, stop, signed } = startDriver(config, { poster: botSecret("poster", stackRunId) })
		try {
			const ready = await readyOf(child, lines, stderr)
			await expectOwnPostServed(m, l2, registry, config, ready, label)
			// Without the key the bot holds no record, so the route answers as for an unknown path, never with a body.
			const records = await fetch(`${ready.url}/v1/records/latest`, { redirect: "error" })
			expect([records.status, await records.text()]).toEqual([404, ""])
			expect(storesOf(child.pid as number)).toHaveLength(1)
		} finally {
			void stop()
		}
		await expectStoppedClean(child.pid as number, exited, runId)
		expect(await signed()).toBe(0)
	})
})

describe.skipIf(!RUN)("the standalone bot's start-up refusals against the local stack", () => {
	const stackRunId = `it-standalone-roles-${process.pid}-${randomBytes(3).toString("hex")}`
	const other = `${stackRunId}-other`
	let m: Manifest
	let registry: Hex

	beforeAll(async () => {
		m = JSON.parse(readFileSync(MANIFEST as string, "utf8")) as Manifest
		registry = await deployRegistry(await connectL2(m.aztecNode), stackRunId)
	})

	it("exits on a registry whose poster is not the poster secret's account", async () => {
		const poster = botSecret("poster", other)
		const { code, stderr } = await exitOf(configOf(m, registry, `${stackRunId}-poster`, await freePort()), { poster })
		expect(stderr).toContain(`the registry's poster is not 0x${BigInt(await actorAddressOf(poster)).toString(16)}`)
		expect(code).toBe(1)
	})

	it("exits on a registry whose birth intake is not the intake secret's account", async () => {
		const token = m.bridge?.token
		if (!token) throw new Error("the stack's manifest names no labelled token")
		const intake = botSecret("intake", other)
		const config = configOf(m, registry, `${stackRunId}-intake`, await freePort(), [token])
		const { code, stderr } = await exitOf(config, { poster: botSecret("poster", stackRunId), intake })
		expect(stderr).toContain(`the registry's birth intake is not ${await actorAddressOf(intake)}`)
		expect(code).toBe(1)
	})
})
