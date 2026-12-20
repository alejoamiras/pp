// The mock enclave as a child process, and its wire, for the test files that drive it. The image deletes `src/testing/`.
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"

import { type ChildProcess, spawn } from "node:child_process"
import { readFileSync, rmSync, statSync } from "node:fs"
import * as net from "node:net"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"

import { FrameReader, frame } from "../framing"

const ENTRY = fileURLToPath(new URL("./mock-enclave.ts", import.meta.url))

/** One request frame to the enclave on `port`, and its response frame's text; `undefined` when it closes unanswered. */
export function roundTripOrClosed(port: number, bytes: Buffer): Promise<string | undefined> {
	return new Promise((resolve) => {
		const reader = new FrameReader()
		const client = net.connect(port, "127.0.0.1", () => client.write(bytes))
		client.on("data", (chunk) => {
			const frames = reader.push(chunk)
			if (frames.length > 0) {
				client.end()
				resolve(frames[0]!.toString("utf8"))
			}
		})
		client.on("close", () => resolve(undefined))
		client.on("error", () => resolve(undefined))
	})
}

/** As `roundTripOrClosed`, failing when the enclave closes unanswered. */
export async function roundTrip(port: number, bytes: Buffer): Promise<string> {
	const answer = await roundTripOrClosed(port, bytes)
	if (answer === undefined) throw new Error("the enclave closed the connection unanswered")
	return answer
}

export const call = (port: number, method: string, params?: unknown) => roundTrip(port, frame(jsonStringify({ method, params })))

export const callOrClosed = (port: number, method: string, params?: unknown) =>
	roundTripOrClosed(port, frame(jsonStringify({ method, params })))

export type ChildEnclave = { child: ChildProcess; port: number; output: () => string }

/** A shared-memory ring of bb.js's native sync server, with the inode its caller maps, so only that file is ever removed. */
export type Ring = { path: string; inode: number }

const code = (err: unknown) => (err as NodeJS.ErrnoException).code
const reason = (err: unknown) => (err instanceof Error ? err.message : String(err))

/**
 * The rings `pid` shares with the native `bb` processes bb.js started for it: each is named for its caller. None once
 * `pid` has gone; throws when its maps cannot be read.
 */
export function ringsOf(pid: number): Ring[] {
	let maps: string
	try {
		maps = readFileSync(`/proc/${pid}/maps`, "utf8")
	} catch (err) {
		if (code(err) === "ENOENT") return []
		throw err
	}
	const rings = new Map<string, number>()
	for (const line of maps.split("\n")) {
		const [, , , , inode, path] = line.trim().split(/\s+/)
		if (path?.startsWith(`/dev/shm/bb-sync-${pid}-`)) rings.set(path, Number(inode))
	}
	return [...rings].map(([path, inode]) => ({ path, inode }))
}

/** Whether `ring.path` still names the file recorded; another file there since is not ours. A failed check says why. */
function check(ring: Ring): "there" | "gone" | string {
	try {
		return statSync(ring.path).ino === ring.inode ? "there" : "gone"
	} catch (err) {
		return code(err) === "ENOENT" ? "gone" : `${ring.path} (${reason(err)})`
	}
}

const present = (rings: Map<string, Ring>) => [...rings.values()].filter((r) => check(r) !== "gone")

/** Removes, by inode, each of `rings` still there: the rings removed, and each it could not check or remove. */
function removeStale(rings: Map<string, Ring>): { removed: Ring[]; failed: string[] } {
	const removed: Ring[] = []
	const failed: string[] = []
	for (const ring of rings.values()) {
		const state = check(ring)
		if (state !== "there") {
			if (state !== "gone") failed.push(state)
			continue
		}
		try {
			rmSync(ring.path)
			removed.push(ring)
		} catch (err) {
			if (code(err) !== "ENOENT") failed.push(`${ring.path} (${reason(err)})`)
		}
	}
	return { removed, failed }
}

/**
 * Environment that leaves bb.js no native binary, as the image does by deleting it, so every thread of the enclave runs
 * Wasm in-process and its memory is the image's.
 */
export const NO_NATIVE_BB: Record<string, string> = { BB_BINARY_PATH: fileURLToPath(new URL("./no-native-bb", import.meta.url)) }

/** How long an enclave gets to end on SIGTERM before its group is killed. */
const REAP_GRACE_MS = 5_000
/** How long an exited enclave's group gets to empty, its `bb` servers removing their rings, before it is killed. */
const GROUP_GRACE_MS = 5_000
/** How long SIGKILL gets to empty a group. */
const KILL_SETTLE_MS = 2_000
/** How long a reap waits for a stopped enclave's group to settle. */
const SETTLED_MS = GROUP_GRACE_MS + KILL_SETTLE_MS + 1_000
/** The timeout a file's `afterAll(reapChildEnclaves, …)` needs: a reap can take its grace and then its settling. */
export const REAP_TIMEOUT_MS = REAP_GRACE_MS + SETTLED_MS + 5_000

/** How an enclave's group ended: the recorded rings settling removed, and what, if anything, went wrong. */
type Settled = { pgid: number; removed: Ring[]; problem?: string }

/**
 * A spawned enclave: the rings it was seen to map while it ran, what went wrong stopping or reading it, and its group's
 * end once it has exited.
 */
type Spawned = {
	child: ChildProcess
	rings: Map<string, Ring>
	problems: string[]
	exited: Promise<void>
	settled: Promise<Settled>
}

/** Every enclave spawned since the last reap, early exits included. */
const unreaped: Spawned[] = []

const running = ({ child }: Spawned) => child.exitCode === null && child.signalCode === null

/** `promise`'s outcome, or undefined once `ms` have passed. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => resolve(undefined), Math.max(0, ms))
		promise.then(
			(value) => {
				clearTimeout(timer)
				resolve(value)
			},
			(err) => {
				clearTimeout(timer)
				reject(err)
			},
		)
	})
}

/** Whether `pid` names a live process; EPERM still means one exists. */
function exists(pid: number): boolean {
	try {
		process.kill(pid, 0)
		return true
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM"
	}
}

function killGroupNow(pgid: number): void {
	try {
		process.kill(-pgid, "SIGKILL")
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err
	}
}

/** Whether group `pgid` is gone by `deadline`: a member, even a zombie awaiting its reaping, keeps it signallable. */
async function groupGoneBy(pgid: number, deadline: number): Promise<boolean> {
	for (;;) {
		try {
			process.kill(-pgid, 0)
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ESRCH") return true
		}
		if (performance.now() >= deadline) return false
		await sleep(50)
	}
}

const named = (rings: Ring[]) => rings.map((r) => r.path).join(", ") || "no recorded ring"
const unrecorded = (pgid: number) => `any other /dev/shm/bb-sync-${pgid}-* is left`

/** Adds the rings `enclave` maps now; only while it runs, when its pid cannot name a stranger. */
function record(enclave: Spawned): void {
	if (!running(enclave)) return
	try {
		for (const ring of ringsOf(enclave.child.pid as number)) enclave.rings.set(ring.path, ring)
	} catch (err) {
		enclave.problems.push(`could not read its rings: ${reason(err)}`)
	}
}

/**
 * Ends the group of an enclave that has just exited. Its native `bb` servers watch for their parent's death and remove
 * their rings, so the group gets the grace to empty; what is left then gets SIGKILL. The group never gets a graceful
 * signal, which would reach `bb` while its caller may still hash. The fence keeps @pp/run-isolation's killGroup out of
 * tee-enclave, so this copy of its order is deliberate.
 */
async function endGroup(pgid: number): Promise<"gone" | "killed" | "outlived"> {
	if (await groupGoneBy(pgid, performance.now() + GROUP_GRACE_MS)) return "gone"
	// With its leader gone, a member, even a zombie, keeps the number reserved, so no process can hold that pid; one
	// that does means this group has ended and the number is someone else's.
	if (exists(pgid)) return "gone"
	killGroupNow(pgid)
	return (await groupGoneBy(pgid, performance.now() + KILL_SETTLE_MS)) ? "killed" : "outlived"
}

/**
 * Ends an exited enclave's group, then removes by inode, as hardening, each recorded ring still there. A group that
 * needed SIGKILL is a problem, since a `bb` that did may have left rings nothing recorded; one that outlives it keeps
 * its rings. Every problem names the rings removed or left.
 */
async function settle(pgid: number, recorded: Map<string, Ring>): Promise<Settled> {
	try {
		const end = await endGroup(pgid)
		if (end === "outlived") {
			return { pgid, removed: [], problem: `outlived SIGKILL; left in place: ${named(present(recorded))}; ${unrecorded(pgid)}` }
		}
		const { removed, failed } = removeStale(recorded)
		const notes = [
			...(end === "killed" ? ["needed SIGKILL after its enclave exited"] : []),
			...(failed.length > 0 ? [`could not check or remove ${failed.join(", ")}`] : []),
		]
		if (notes.length === 0) return { pgid, removed }
		return { pgid, removed, problem: `${notes.join("; ")}; removed ${named(removed)}; ${unrecorded(pgid)}` }
	} catch (err) {
		return { pgid, removed: [], problem: `${reason(err)}; left in place: ${named(present(recorded))}; ${unrecorded(pgid)}` }
	}
}

/** Tracks `child` from its spawn: its group is settled the moment it exits, whenever and however that is. */
function track(child: ChildProcess): Spawned {
	const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
	const rings = new Map<string, Ring>()
	const pgid = child.pid as number
	const enclave: Spawned = { child, rings, problems: [], exited, settled: exited.then(() => settle(pgid, rings)) }
	unreaped.push(enclave)
	return enclave
}

/** SIGTERM to the enclave alone; SIGKILL to its group only past the grace, while the enclave still holds its number. */
async function stop(enclave: Spawned): Promise<void> {
	record(enclave)
	try {
		enclave.child.kill("SIGTERM")
		await within(enclave.exited, REAP_GRACE_MS)
		if (!running(enclave)) return
		killGroupNow(enclave.child.pid as number)
		enclave.problems.push("outlasted SIGTERM and needed SIGKILL")
	} catch (err) {
		enclave.problems.push(`could not be stopped: ${reason(err)}`)
	}
}

/** The reaps called so far, each starting once the one before it has ended. */
let queue: Promise<unknown> = Promise.resolve()

/**
 * Stops every enclave `startChildEnclave` spawned that still runs, for a file's `afterAll`, then collects how each
 * enclave's group ended since the last reap: SIGTERM to the enclave, so each native `bb` bb.js started for it ends with
 * it and removes its own shared-memory rings, and SIGKILL only past the grace. Resolves with the recorded rings a group
 * left and its settling then removed, by inode, as hardening: none when every `bb` ended on its own. Rejects naming each
 * group that did not end on its own, and the rings it may have left.
 */
export function reapChildEnclaves(): Promise<Ring[]> {
	// Each call runs its own reap after the last has ended, so none collects an enclave twice and an enclave spawned
	// during one is the next call's.
	const reaped = queue.then(reap, reap)
	queue = reaped.catch(() => undefined)
	return reaped
}

/** Stops and collects the enclaves unreaped when it starts; one spawned since is left for the next reap. */
async function reap(): Promise<Ring[]> {
	const batch = [...unreaped]
	await Promise.all(batch.filter(running).map(stop))
	const ended = await Promise.all(
		batch.map(async (e) => {
			const pgid = e.child.pid as number
			const settled = await within(e.settled, SETTLED_MS)
			// One that has not settled stays for the next reap to collect.
			const i = unreaped.indexOf(e)
			if (settled && i >= 0) unreaped.splice(i, 1)
			const outcome = settled ?? {
				pgid,
				removed: [],
				problem: `did not settle in time; recorded ${named(present(e.rings))}, which settling may still remove; ${unrecorded(pgid)}`,
			}
			const problems = [...e.problems.splice(0), ...(outcome.problem ? [outcome.problem] : [])]
			if (problems.length > 0 && !outcome.problem) problems.push(`removed ${named(outcome.removed)}; ${unrecorded(pgid)}`)
			return { pgid, removed: outcome.removed, problems }
		}),
	)
	const problems = ended.flatMap((e) => (e.problems.length > 0 ? [`group ${e.pgid} ${e.problems.join("; ")}`] : []))
	if (problems.length > 0) throw new Error(`child enclaves not reaped cleanly: ${problems.join(" | ")}`)
	return ended.flatMap((e) => e.removed)
}

/**
 * The mock enclave as a child process in its own process group, on a port the OS picks; everything it writes is kept.
 * `env` adds to this process's environment.
 */
export async function startChildEnclave(env: Record<string, string> = {}): Promise<ChildEnclave> {
	const child = spawn(process.execPath, [ENTRY], {
		detached: true,
		env: { ...process.env, ...env, OXIDE_TEE_LISTEN_PORT: "0" },
		stdio: ["ignore", "pipe", "pipe"],
	})
	const enclave = child.pid === undefined ? undefined : track(child)
	let output = ""
	const port = await new Promise<number>((resolve, reject) => {
		const take = (chunk: Buffer) => {
			output += chunk.toString("utf8")
			const listening = /listening on 127\.0\.0\.1:(\d+)\r?\n/.exec(output)
			if (listening) resolve(Number(listening[1]))
		}
		child.stdout!.on("data", take)
		child.stderr!.on("data", take)
		child.once("exit", (code) => reject(new Error(`enclave exited ${code}: ${output}`)))
		child.once("error", reject)
	})
	// Its threads have started their native servers by the time it listens.
	if (enclave) record(enclave)
	return { child, port, output: () => output }
}
