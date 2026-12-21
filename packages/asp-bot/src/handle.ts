import { type ChildProcess, spawn } from "node:child_process"
import { createWriteStream, mkdirSync, rmSync, type WriteStream } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { type Hex, MAX_OBSERVATION_LAG, type RootRecord } from "@pp/label-paths"
import { registryPath, releaseRows } from "@pp/run-isolation/ports"
import { killGroup, own } from "@pp/run-isolation/process"
import type { L1Tag } from "./l1"
import type { SignedAspLists } from "@pp/bridge-core/asp-record"
import { errorText } from "./error-text"
import { decodeRecord, decodeSigned, line, type PostNowReply, parseLine, type ReadyEvent } from "./protocol"
import { checkSignerConfig, signerConfig } from "./record-signer"

/** The stack manifest's fields the bot reads; a full `StackManifest` satisfies it. */
export type BotManifest = { l1Rpc: string; aztecNode: string; pool: { aspRegistry: Hex; aspApiUrl: string } }

export type BotConfig = {
	manifest: BotManifest
	/** The registry's `AztecAddress.toString()`. */
	registry: Hex
	/** Labelled tokens whose births the intake approves; none by default, so the birth root stays 0. */
	tokens?: Hex[]
	tag: L1Tag
	/** Binds the bot's local account seeds to one stack. */
	stackRunId: string
	/** Owns the bot's port row and its log file. */
	runId: string
	/** Holds only the wallet store; default `~/.cache/pp/asp-bot/runs/<runId>`. */
	dataDir?: string
	inclusionMarginSec: number
	/**
	 * Signs a record of each observation with this ASP key, bound to `chainId`, `rollupVersion` and `registry`, on the
	 * standalone bot's default schedule. The key reaches the child in its environment and never leaves it on stdout.
	 */
	asp?: { privateKey: Hex; windowSec: number; chainId: number; rollupVersion: number }
}

export interface BotHandle {
	url: string
	poster: Hex
	birthIntake: Hex
	runId: string
	pgid: number
	/** Resolves with the record a post sent after this call landed; rejects with the bot's reason, or at once after exit or `stop()`. */
	postNow(timeoutMs?: number): Promise<RootRecord>
	/**
	 * Stops the bot (stdin closed and SIGTERM to it alone), then what is left of its process group, SIGKILL
	 * only past `killAfterMs`; releases the run's port rows, and removes `dataDir` when asked. Rejects, keeping
	 * both, when a member outlives SIGKILL. Idempotent.
	 */
	stop(): Promise<void>
}

export type StartOptions = {
	removeDataOnStop?: boolean
	readyTimeoutMs?: number
	/** An abort before ready rejects the start and stops the child, as a timeout does. */
	signal?: AbortSignal
	/**
	 * Each record the child signed, with its lists, read back from the version-1 wire form; never once `stop()` was
	 * called. A line that does not parse, and a throw from here, go to the bot's log.
	 */
	onSigned?(r: SignedAspLists): void
	killAfterMs?: number
	/** Test seams: the child's command line and the port release. */
	command?: string[]
	releasePorts?: (runId: string) => Promise<void>
}

const CACHE = join(homedir(), ".cache", "pp", "asp-bot")
const ASP_NAMES = { cadence: "cadenceSec", margin: "inclusionMarginSec", lag: "checkpointLagSec", window: "asp.windowSec" }
const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url))
/** How long `stop` keeps logging the child's output once its group has gone; only a process outside it can hold the pipes. */
const OUTPUT_DRAIN_MS = 1_000

/** Whether `p` settles within `ms`. */
function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve(false), ms)
		void p.then(() => {
			clearTimeout(timer)
			resolve(true)
		})
	})
}

/**
 * Logs the child's stdout and stderr, and gives its stdout `lines`. `end` waits until both have closed, which is after
 * their last line or chunk is in the log, or `OUTPUT_DRAIN_MS`: the child's exit can come first. It then closes the
 * parent's ends and ends the log.
 */
function logOutput(child: ChildProcess, log: WriteStream) {
	child.stderr?.pipe(log, { end: false })
	const lines = createInterface({ input: child.stdout as NodeJS.ReadableStream })
	lines.on("line", (text) => log.writable && log.write(`${text}\n`))
	const closed = Promise.all([lines, child.stderr].map((s) => new Promise((r) => (s ? s.once("close", r) : r(s)))))
	const end = async () => {
		// A child that never started has no output; Bun never closes its pipes.
		if (child.pid !== undefined && !(await settlesWithin(closed, OUTPUT_DRAIN_MS)) && log.writable)
			log.write(`[asp-bot] output still open ${OUTPUT_DRAIN_MS} ms after the group's exit; the log ends here\n`)
		// A pipe still held from outside the group would otherwise keep the caller's process alive.
		child.stdout?.destroy()
		child.stderr?.destroy()
		await new Promise((r) => (log.destroyed ? r(undefined) : log.end(r)))
	}
	return { lines, end }
}

const releaseByRunId = (registry: string) => async (runId: string) => {
	if (!(await releaseRows(runId, registry))) throw new Error(`${registry} stayed locked; the rows owned by ${runId} are still there`)
}

/** Resolves on the `ready` line `onReady` receives; rejects on exit, spawn error, timeout or abort. */
function waitReady(
	child: ChildProcess,
	o: StartOptions,
	logPath: string,
	onReady: (f: (e: ReadyEvent) => void) => void,
): Promise<ReadyEvent> {
	const ms = o.readyTimeoutMs ?? 300_000
	return new Promise<ReadyEvent>((ok, fail) => {
		const settle = (f: () => void) => {
			clearTimeout(timer)
			o.signal?.removeEventListener("abort", onAbort)
			f()
		}
		const timer = setTimeout(() => settle(() => fail(new Error(`asp-bot not ready after ${ms} ms; log: ${logPath}`))), ms)
		const onAbort = () => settle(() => fail(o.signal?.reason ?? new Error("aborted")))
		if (o.signal?.aborted) return onAbort()
		o.signal?.addEventListener("abort", onAbort, { once: true })
		onReady((e) => settle(() => ok(e)))
		child.once("exit", (code, signal) =>
			settle(() => fail(new Error(`asp-bot exited (${signal ?? code}) before ready; log: ${logPath}`))),
		)
		child.once("error", (e) => settle(() => fail(e)))
	})
}

/** Matches post-now replies to requests by id. Once closed, pending and later requests reject at once. */
function postNowChannel(child: ChildProcess) {
	const pending = new Map<number, { ok: (r: RootRecord) => void; fail: (e: Error) => void }>()
	let nextId = 1
	let closed: string | undefined
	const close = (why: string) => {
		closed ??= why
		for (const p of pending.values()) p.fail(new Error(closed))
		pending.clear()
	}
	const deliver = (r: PostNowReply) => {
		const p = pending.get(r.id)
		pending.delete(r.id)
		if (p) r.ok ? p.ok(decodeRecord(r.record)) : p.fail(new Error(r.reason))
	}
	const postNow = (timeoutMs = 120_000) =>
		new Promise<RootRecord>((ok, fail) => {
			if (closed) return fail(new Error(closed))
			const id = nextId++
			const timer = setTimeout(() => {
				pending.delete(id)
				fail(new Error("timeout"))
			}, timeoutMs)
			const settled =
				<T>(f: (v: T) => void) =>
				(v: T) => {
					clearTimeout(timer)
					f(v)
				}
			pending.set(id, { ok: settled(ok), fail: settled(fail) })
			child.stdin?.write(line({ cmd: "post-now", id }))
		})
	return { postNow, deliver, close }
}

/**
 * Starts the bot and its embedded PXE in a child process in its own process group, and resolves on
 * its `ready` line, which it prints once `/latest` serves. A start that fails cleans up as `stop()` does.
 */
export async function startBot(c: BotConfig, o: StartOptions = {}): Promise<BotHandle> {
	o.signal?.throwIfAborted()
	// Ports are released by owner id, so a shared id would release the stack's rows too.
	if (c.runId === c.stackRunId) throw new Error(`runId must differ from stackRunId (${c.stackRunId})`)
	const margin = c.inclusionMarginSec
	if (!Number.isSafeInteger(margin) || margin < 0 || BigInt(margin) >= MAX_OBSERVATION_LAG)
		throw new RangeError(`inclusionMarginSec must be in [0, ${MAX_OBSERVATION_LAG}): ${margin}`)
	if (c.asp) checkSignerConfig(signerConfig({ ...c.asp, registry: c.registry, inclusionMarginSec: margin }), ASP_NAMES)
	const dataDir = c.dataDir ?? join(CACHE, "runs", c.runId)
	mkdirSync(join(dataDir, "tmp"), { recursive: true })
	mkdirSync(join(CACHE, "logs"), { recursive: true })
	const logPath = join(CACHE, "logs", `${c.runId}.log`)
	const log = createWriteStream(logPath, { flags: "a" })
	// A full disk must cost the log, not crash the caller with an unhandled stream error.
	log.on("error", (e) => process.stderr.write(`[asp-bot] log ${logPath}: ${e.message}\n`))
	// Resolved once: the child claims here and `stop` releases here, even if the caller's env changes between.
	const registry = registryPath()
	const bun = process.versions.bun ? process.execPath : "bun"
	const [cmd, ...args] = o.command ?? [bun, CLI, "run"]
	const child = spawn(cmd as string, args, {
		detached: true,
		stdio: ["pipe", "pipe", "pipe"],
		env: {
			PATH: process.env.PATH ?? "",
			HOME: process.env.HOME ?? homedir(),
			TMPDIR: join(dataDir, "tmp"),
			PP_PORTS_REGISTRY: registry,
			PP_BOT_CONFIG: JSON.stringify({ ...c, dataDir }),
		},
	})
	const owned = own(child)
	const pgid = child.pid as number
	const output = logOutput(child, log)

	const channel = postNowChannel(child)
	child.once("exit", (code, signal) => channel.close(`asp-bot exited (${signal ?? code}); log: ${logPath}`))
	// A line still buffered when the child dies fails its flush with EPIPE; no later command can reach it either.
	child.stdin?.on("error", (e) => {
		channel.close(`asp-bot stdin: ${e.message}; log: ${logPath}`)
		if (log.writable) log.write(`[asp-bot] stdin: ${e.message}\n`)
	})
	let onReady: ((e: ReadyEvent) => void) | undefined
	let stopped = false
	const note = (text: string) => log.writable && log.write(`[asp-bot] ${text}\n`)
	const signed = (e: Record<string, unknown>) => {
		if (stopped || !o.onSigned) return
		let r: SignedAspLists
		try {
			r = decodeSigned(e)
		} catch (err) {
			return note(`signed line refused: ${errorText(err)}`)
		}
		try {
			o.onSigned(r)
		} catch (err) {
			note(`onSigned threw: ${errorText(err)}`)
		}
	}
	output.lines.on("line", (text) => {
		const e = parseLine(text)
		if (e?.event === "ready") onReady?.(e as ReadyEvent)
		if (e?.event === "post-now") channel.deliver(e as PostNowReply)
		if (e?.event === "signed") signed(e)
	})

	let stopping: Promise<void> | undefined
	const stop = () => {
		stopped = true
		channel.close("asp-bot stopped")
		stopping ??= (async () => {
			// The bot stops on either; its group (the PXE's bb helpers) is signalled only once it has gone.
			child.stdin?.end()
			// A member still running may hold the port or the store: both stay, as the launcher leaves its rows.
			// Only a failed group stop is retried: once the rows are released, a new bot may claim them under
			// the same id.
			const gone = await killGroup(owned, o.killAfterMs ?? 30_000).catch((e: unknown) => {
				stopping = undefined
				throw e
			})
			if (!gone) {
				stopping = undefined
				throw new Error(`asp-bot's group ${pgid} outlived SIGKILL; its port rows and ${dataDir} stay`)
			}
			await (o.releasePorts ?? releaseByRunId(registry))(c.runId)
			if (o.removeDataOnStop) rmSync(dataDir, { recursive: true, force: true })
			await output.end()
		})()
		return stopping
	}

	let ready: ReadyEvent
	try {
		ready = await waitReady(child, o, logPath, (f) => {
			onReady = f
		})
	} catch (e) {
		await stop()
		throw e
	}

	return {
		url: ready.url,
		poster: ready.poster as Hex,
		birthIntake: ready.birthIntake as Hex,
		runId: c.runId,
		pgid,
		postNow: channel.postNow,
		stop,
	}
}
