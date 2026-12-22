import { rmSync } from "node:fs"
import type { Fr } from "@aztec-labs/aztec.js/fields"
import { ownedWalletStore } from "@pp/bridge-core/sandbox"
import { type Hex, MAX_OBSERVATION_LAG } from "@pp/label-paths"
import { claimRows, releaseNamed } from "@pp/run-isolation/ports"
import { CleanupStack } from "@pp/run-isolation/process"
import { type AspScope, BOT_PRODUCT, fetchScopedLeaves, fetchScopedRoot, isBotUserAgent } from "./asp"
import { MAX_LIST_CADENCE_SEC } from "./decide"
import { type LivePost, liveFrom } from "./live"
import { ownPosts } from "./own-posts"
import { Poster, type Ports } from "./loop"
import {
	checkSignerConfig,
	RecordSigner,
	type SignedRecord,
	type SignerConfig,
	type SigningSchedule,
	signerConfig,
	signingSchedule,
} from "./record-signer"
import { Runner } from "./runner"
import { LatestRecord, SnapshotBook, serve } from "./server"
import { errorText, fixed } from "./error-text"
import { privateKeyToAddress } from "viem/accounts"

export { isBotUserAgent } from "./asp"
export { scheduleSec } from "./record-signer"

export type StandaloneBotConfig = {
	deployment: {
		l1Rpc: string
		aztecNode: string
		aspApiUrl: string
		/** The L1 ASPRegistry the pool roots come from. */
		aspRegistry: Hex
		/** With `chainId`, names the pool on a multi-pool ASP API. */
		entrypoint: Hex
		chainId: number
		/** The Aztec registry's `AztecAddress.toString()`. */
		registry: Hex
		/** Labelled tokens whose births the intake approves. */
		tokens: Hex[]
		/** The 20-byte address the registry pins as the ASP key; exactly when `secrets.aspSigner` is set. */
		aspSigner?: Hex
		/** The registry's window: how long after a signature a client's anchor may be, in [1, 2^32). */
		aspWindowSec?: number
		/** The Aztec rollup version each signed record names. */
		rollupVersion?: number
	}
	/** Owns the port row. */
	runId: string
	port: number
	inclusionMarginSec: number
	postTimeoutSec: number
	/** The least Aztec chain time between two list-changing posts, in [0, MAX_LIST_CADENCE_SEC]; default 0, each change at once. */
	listCadenceSec?: number
	/** Sent with every ASP API request; default `pp-aztec-bridge-bot/<version>`. Must start with that product token. */
	userAgent?: string
	/** Birth receipt reads in flight at once, in [1, 32]; default 8. */
	readConcurrency?: number
	/** A tick that takes longer than this to decide writes `tick_slow`, in [1, 1799]; default 300. */
	tickWarnSec?: number
	/** Ticks of pending births not falling, or unresolved ones, before one warning, in [1, 1000]; default 10. */
	pendingStallTicks?: number
	/** Aztec chain time between two signatures of unchanged roots, in seconds; default 300. */
	signCadenceSec?: number
	/** How far the checkpointed tip trails the blocks clients anchor to, in seconds; default 60. */
	checkpointLagSec?: number
}

/** `intake` exactly when `deployment.tokens` is non-empty; `aspSigner`, a 32-byte secp256k1 key, exactly when `deployment.aspSigner` is set. */
export type BotSecrets = { poster: Fr; intake?: Fr; aspSigner?: Hex }

export type StandaloneOptions = {
	signal: AbortSignal
	/** Once, when `/latest` first serves a post this process checkpointed, which it names. */
	onReady?(r: { url: string; post: LivePost }): void
	/** Default: JSON lines on stderr. Fields carry no secret. */
	log?: Ports["log"]
	/** Each record the ASP key signed, with the lists behind its root; never after the abort. */
	onSigned?(r: SignedRecord): void
}

const stderrLog: Ports["log"] = (event, fields) =>
	process.stderr.write(`${JSON.stringify({ event, ...fields }, (_, v) => (typeof v === "bigint" ? v.toString() : v))}\n`)

/** @throws RangeError naming the first field out of range */
export function checkStandaloneConfig(c: StandaloneBotConfig, s: BotSecrets): void {
	const margin = c.inclusionMarginSec
	if (!Number.isSafeInteger(margin) || margin < 0 || BigInt(margin) >= MAX_OBSERVATION_LAG)
		throw fixed(new RangeError(`inclusionMarginSec must be in [0, ${MAX_OBSERVATION_LAG}): ${margin}`))
	if (!Number.isSafeInteger(c.postTimeoutSec) || c.postTimeoutSec <= 0)
		throw fixed(new RangeError(`postTimeoutSec must be positive: ${c.postTimeoutSec}`))
	const cadence = c.listCadenceSec ?? 0
	if (!Number.isSafeInteger(cadence) || cadence < 0 || cadence > MAX_LIST_CADENCE_SEC)
		throw fixed(new RangeError(`listCadenceSec must be in [0, ${MAX_LIST_CADENCE_SEC}]: ${cadence}`))
	if (!Number.isInteger(c.port) || c.port < 1 || c.port > 65_535) throw fixed(new RangeError(`port must be in [1, 65535]: ${c.port}`))
	checkWithin("readConcurrency", c.readConcurrency, 1, 32)
	checkWithin("tickWarnSec", c.tickWarnSec, 1, 1799)
	checkWithin("pendingStallTicks", c.pendingStallTicks, 1, 1000)
	if (c.deployment.tokens.length > 0 !== (s.intake !== undefined))
		throw fixed(new RangeError("secrets.intake is required with tokens and refused without them"))
	checkAspConfig(c)
	checkAspSigner(c, s)
}

const U32_MAX = 2 ** 32 - 1

/** The ASP key and its schedule; no message names the key. */
function checkAspSigner(c: StandaloneBotConfig, s: BotSecrets): void {
	const d = c.deployment
	if ((d.aspSigner !== undefined) !== (s.aspSigner !== undefined))
		throw fixed(new RangeError("secrets.aspSigner is required with deployment.aspSigner and refused without it"))
	checkWithin("signCadenceSec", c.signCadenceSec, 1, U32_MAX)
	checkWithin("checkpointLagSec", c.checkpointLagSec, 0, U32_MAX)
	checkWithin("deployment.aspWindowSec", d.aspWindowSec, 1, U32_MAX)
	checkWithin("deployment.rollupVersion", d.rollupVersion, 0, Number.MAX_SAFE_INTEGER)
	if (d.aspSigner === undefined) return
	if (typeof d.aspSigner !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(d.aspSigner))
		throw fixed(new RangeError("deployment.aspSigner must be a 20-byte hex address"))
	for (const k of ["aspWindowSec", "rollupVersion"] as const)
		if (d[k] === undefined) throw fixed(new RangeError(`deployment.${k} is required with deployment.aspSigner`))
	const sc = signerConfigOf(c, s)
	if (!sc) return
	try {
		checkSignerConfig(sc, {
			cadence: "signCadenceSec",
			margin: "inclusionMarginSec",
			lag: "checkpointLagSec",
			window: "deployment.aspWindowSec",
		})
	} catch (e) {
		throw fixed(e as RangeError)
	}
	if (privateKeyToAddress(sc.privateKey).toLowerCase() !== d.aspSigner.toLowerCase())
		throw fixed(new RangeError("secrets.aspSigner is not the key of deployment.aspSigner"))
}

/** Hands each signed record to `o.onSigned`, and none once `o.signal` has aborted. */
export const signedSink =
	(o: Pick<StandaloneOptions, "signal" | "onSigned">) =>
	(r: SignedRecord): void => {
		if (!o.signal.aborted) o.onSigned?.(r)
	}

type ScheduleFields = Pick<StandaloneBotConfig, "inclusionMarginSec" | "signCadenceSec" | "checkpointLagSec">

const scheduleSettings = (c: ScheduleFields) => ({
	inclusionMarginSec: c.inclusionMarginSec,
	cadenceSec: c.signCadenceSec,
	checkpointLagSec: c.checkpointLagSec,
})

/** The schedule a bot run with `c` signs on, as its start check reads it: its window must be longer than `scheduleSec` of it. */
export const standaloneSchedule = (c: ScheduleFields): SigningSchedule => signingSchedule(scheduleSettings(c))

/** The signer's settings, or null when the bot signs nothing; read only after `checkStandaloneConfig`. */
export function signerConfigOf(c: StandaloneBotConfig, s: BotSecrets): SignerConfig | null {
	const d = c.deployment
	if (d.aspSigner === undefined || s.aspSigner === undefined) return null
	return signerConfig({
		privateKey: s.aspSigner,
		chainId: d.chainId,
		rollupVersion: d.rollupVersion ?? 0,
		registry: d.registry,
		windowSec: d.aspWindowSec ?? 0,
		...scheduleSettings(c),
	})
}

/** An optional integer setting, absent or in `[min, max]`. */
function checkWithin(name: string, v: number | undefined, min: number, max: number): void {
	if (v !== undefined && (!Number.isSafeInteger(v) || v < min || v > max))
		throw fixed(new RangeError(`${name} must be in [${min}, ${max}]: ${v}`))
}

/** The scope and name every ASP request carries, checked at runtime because the config arrives as JSON. */
function checkAspConfig(c: StandaloneBotConfig): void {
	const { chainId, entrypoint } = c.deployment
	if (!Number.isSafeInteger(chainId) || chainId <= 0)
		throw fixed(new RangeError(`deployment.chainId must be a positive integer: ${chainId}`))
	if (typeof entrypoint !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(entrypoint))
		throw fixed(new RangeError("deployment.entrypoint must be a 20-byte hex address"))
	const ua = c.userAgent
	if (ua !== undefined && !isBotUserAgent(ua))
		throw fixed(new RangeError(`userAgent must be printable ASCII of at most 128 characters starting with ${BOT_PRODUCT}`))
}

const scopeOf = (d: StandaloneBotConfig["deployment"]): AspScope => ({ chainId: d.chainId, entrypoint: d.entrypoint })

/** The bot's leaves for its pool, which a multi-pool ASP API tells apart only by the scope. */
export const scopedLeaves = (d: StandaloneBotConfig["deployment"], userAgent?: string) => () =>
	fetchScopedLeaves(d.aspApiUrl, scopeOf(d), { userAgent })

/** The root the ASP API claims for the bot's pool, under the same scope and User-Agent as its leaves. */
export const scopedRoot = (d: StandaloneBotConfig["deployment"], userAgent?: string) => () =>
	fetchScopedRoot(d.aspApiUrl, scopeOf(d), { userAgent })

/** The operator's terms for its API: the root at most once per pool every 5 minutes, the leaves only when it changes. */
export const ASP_FLOOR_MS = 300_000

/** How long an abort waits for the in-flight step once the wallet under it has stopped. */
const DRAIN_MS = 10_000

/**
 * Steps `runner` once a second until `signal` aborts, keeping the step in flight in `inflight.step`
 * so teardown can drain it once the wallet under it stops.
 */
async function loop(runner: Runner, signal: AbortSignal, inflight: { step?: Promise<unknown> }): Promise<void> {
	let wake = () => {}
	const aborted = new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }))
	while (!signal.aborted) {
		inflight.step = runner.step()
		await Promise.race([inflight.step, aborted])
		if (signal.aborted) return
		const timer = setTimeout(() => wake(), 1_000)
		await Promise.race([new Promise<void>((r) => (wake = r)), aborted])
		clearTimeout(timer)
	}
}

/** Whether `step` settled before `ms` passed; resolves at whichever comes first. */
async function drain(step: Promise<unknown> | undefined, ms: number): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined
	const settled = await Promise.race([
		step === undefined
			? true
			: step.then(
					() => true,
					() => true,
				),
		new Promise<false>((r) => (timer = setTimeout(() => r(false), ms))),
	])
	clearTimeout(timer)
	return settled
}

const at = () => new Date().toISOString()

/**
 * `log` for the teardown's own lines, swallowing what the logger throws: a line must never change the
 * teardown, and under Bun an abort listener that throws ends the process before any teardown runs.
 */
function teardownLog(log: Ports["log"]): Ports["log"] {
	return (event, fields) => {
		try {
			log(event, fields)
		} catch {
			// A logger that cannot write (a full disk under its file) loses the line, not the teardown.
		}
	}
}

/**
 * `ports` whose `post` records when the post in flight began, for the teardown log; behaves as `ports`
 * otherwise. The poster never runs two posts at once.
 */
export function trackPosts(ports: Ports): { ports: Ports; postingSince: () => number | undefined } {
	let since: number | undefined
	const post: Ports["post"] = async (a, sent) => {
		since = performance.now()
		try {
			return await ports.post(a, sent)
		} finally {
			since = undefined
		}
	}
	return { ports: { ...ports, post }, postingSince: () => since }
}

/**
 * Wraps a teardown step to log one `teardown_step` line when it ends: its name, the time, how long it
 * took, what it threw (rethrown) and the fields it returns. A step that never ends logs nothing, so the
 * last line names the step before it. A logger that throws changes neither outcome.
 */
export function loggedStep(log: Ports["log"], step: string, fn: () => Promise<Record<string, unknown> | undefined>) {
	const say = teardownLog(log)
	return async (): Promise<void> => {
		const start = performance.now()
		const end = (fields?: Record<string, unknown>) =>
			say("teardown_step", { step, at: at(), ms: Math.round(performance.now() - start), ...fields })
		try {
			end(await fn())
		} catch (e) {
			end({ error: errorText(e) })
			throw e
		}
	}
}

/**
 * Runs the poster, the snapshot server and the birth reader in this process, with keys given as
 * values: Ethereum's `latest` block, proving on, the node's gas estimate. Claims exactly `c.port` in the host
 * registry before binding it on 127.0.0.1, and keeps the wallet store on a tmpfs it allocates. Reads
 * no stdin. Resolves once `o.signal` aborts and the server, the wallet, the store and the port row are
 * gone, at any stage of the start; a start that fails removes them too. Nothing is called back after
 * the abort.
 * @throws RangeError for a config out of range; PortClaimConflict when another run holds `c.port`;
 * Error when the registry's roles are not the derived accounts, the host has no tmpfs `/dev/shm`, or
 * the port row could not be released
 */
export async function runStandaloneBot(c: StandaloneBotConfig, s: BotSecrets, o: StandaloneOptions): Promise<void> {
	o.signal.throwIfAborted()
	checkStandaloneConfig(c, s)
	const cleanup = new CleanupStack({ signals: false })
	// A wait the drain outlived can still log; nothing reaches the caller's logger once this resolves.
	let done = false
	const log: Ports["log"] = (event, fields) => {
		if (!done) (o.log ?? stderrLog)(event, fields)
	}
	try {
		await run(c, s, { ...o, log }, cleanup)
	} catch (e) {
		if (!o.signal.aborted) throw e
	} finally {
		const start = performance.now()
		try {
			await cleanup.run()
		} finally {
			teardownLog(log)("teardown_done", { at: at(), ms: Math.round(performance.now() - start) })
			done = true
		}
	}
}

async function run(
	c: StandaloneBotConfig,
	s: BotSecrets,
	o: StandaloneOptions & { log: Ports["log"] },
	cleanup: CleanupStack,
): Promise<void> {
	const log = o.log
	const d = c.deployment
	let postingSince = (): number | undefined => undefined
	o.signal.addEventListener(
		"abort",
		() => {
			const since = postingSince()
			const postMs = since === undefined ? {} : { postMs: Math.round(performance.now() - since) }
			teardownLog(log)("teardown_signal", { at: at(), postInFlight: since !== undefined, ...postMs })
		},
		{ once: true },
	)
	// reapDeadHolder relies on the recorded pid being the listener: this process serves the port itself.
	await claimRows(c.runId, { "asp-bot": c.port }, process.pid, { reapDeadHolder: true })
	cleanup.push(
		loggedStep(log, "port_release", async () => {
			if (!(await releaseNamed([{ port: c.port, service: "asp-bot", owner: c.runId }])))
				throw fixed(new Error(`the port registry stayed locked; ${c.port} is still listed for ${c.runId}`))
		}),
	)
	const store = ownedWalletStore("aspbot")
	cleanup.push(loggedStep(log, "store_remove", async () => void rmSync(store, { recursive: true, force: true })))
	const book = new SnapshotBook()
	const signing = signerConfigOf(c, s)
	const latest = signing ? new LatestRecord() : undefined
	const server = await serve(book, c.port, latest)
	cleanup.push(loggedStep(log, "server_close", async () => void (await server.close())))
	// Runs after the wallet stops (the stack unwinds in reverse) and before the store and server go.
	const inflight: { step?: Promise<unknown> } = {}
	cleanup.push(loggedStep(log, "drain", async () => ({ settled: await drain(inflight.step, DRAIN_MS) })))
	o.signal.throwIfAborted()
	const own = ownPosts(book)
	const live = await liveFrom(
		{
			...d,
			// Not finalized: a reorg can undo a posted root (README, "Known limit: Ethereum reorgs").
			tag: "latest",
			store,
			proverEnabled: true,
			gas: "node",
			postTimeoutSec: c.postTimeoutSec,
			secrets: { poster: s.poster.toString() as Hex, ...(s.intake ? { intake: s.intake.toString() as Hex } : {}) },
			aspRoot: scopedRoot(d, c.userAgent),
			aspLeaves: scopedLeaves(d, c.userAgent),
			onPosted: own.posted,
			checkRoles: true,
			signal: o.signal,
			...(c.readConcurrency ? { readConcurrency: c.readConcurrency } : {}),
		},
		log,
	)
	cleanup.push(loggedStep(log, "wallet_stop", async () => void (await live.stop())))
	const tracked = trackPosts(live.ports)
	postingSince = tracked.postingSince
	o.signal.throwIfAborted()
	const onSigned = signedSink(o)
	const signer =
		signing &&
		new RecordSigner(signing, (r) => {
			latest?.put(r)
			onSigned(r)
		})
	const poster = new Poster(tracked.ports, book, {
		self: live.self,
		...(signer ? { signer } : {}),
		inclusionMarginSec: BigInt(c.inclusionMarginSec),
		aspFloorMs: ASP_FLOOR_MS,
		listCadenceSec: BigInt(c.listCadenceSec ?? 0),
		...(c.tickWarnSec ? { tickWarnSec: c.tickWarnSec } : {}),
		...(c.pendingStallTicks ? { pendingStallTicks: c.pendingStallTicks } : {}),
		stopping: () => o.signal.aborted,
	})
	const served = () => (o.signal.aborted ? undefined : own.served())
	const runner = new Runner({
		// Until its own first post lands, every tick asks for one.
		tick: (postNow) => poster.tick(postNow || own.none()),
		blockNumber: live.blockNumber,
		readiness: () =>
			served() ? { url: server.url, port: server.port, poster: live.poster, birthIntake: live.birthIntake ?? "" } : null,
		emit: (e) => {
			const post = served()
			if (e.event === "ready" && post) o.onReady?.({ url: server.url, post })
		},
		now: Date.now,
		stopped: () => o.signal.aborted,
	})
	await loop(runner, o.signal, inflight)
}
