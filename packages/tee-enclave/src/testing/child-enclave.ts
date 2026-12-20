// The mock enclave as a child process, and its wire, for the test files that drive it. The image deletes `src/testing/`.
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"

import { type ChildProcess, spawn } from "node:child_process"
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs"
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

/** The rings bb.js made for caller `caller` that process `pid` maps: the caller and each of its `bb` servers map them. */
function ringsIn(pid: number, caller: number): Ring[] {
	try {
		const rings = new Map<string, number>()
		for (const line of readFileSync(`/proc/${pid}/maps`, "utf8").split("\n")) {
			const [, , , , inode, path] = line.trim().split(/\s+/)
			if (path?.startsWith(`/dev/shm/bb-sync-${caller}-`)) rings.set(path, Number(inode))
		}
		return [...rings].map(([path, inode]) => ({ path, inode }))
	} catch {
		return []
	}
}

/** The rings `pid` shares with the native `bb` processes bb.js started for it: each is named for its caller. */
export const ringsOf = (pid: number): Ring[] => ringsIn(pid, pid)

function stillThere(ring: Ring): boolean {
	try {
		return statSync(ring.path).ino === ring.inode
	} catch {
		return false
	}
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

/** How an enclave's group ended: the rings left behind and then removed, or what kept it from ending cleanly. */
type Settled = { pgid: number; stale: Ring[] } | { pgid: number; problem: string }

/** A spawned enclave, the rings it was seen to map while it ran, and its group's end once the enclave has exited. */
type Spawned = { child: ChildProcess; rings: Map<string, Ring>; exited: Promise<void>; settled: Promise<Settled> }

/** The enclaves still running. */
const spawned = new Set<Spawned>()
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

/**
 * The members of group `pgid` that have not exited, from Linux's `/proc`; undefined where it cannot be read. A zombie only
 * waits for its parent to reap it, so it is not one.
 */
function liveMembers(pgid: number): number[] | undefined {
	let entries: string[]
	try {
		entries = readdirSync("/proc").filter((e) => /^\d+$/.test(e))
	} catch {
		return undefined
	}
	return entries.map(Number).filter((pid) => {
		try {
			const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
			const [state, , pgrp] = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
			return Number(pgrp) === pgid && state !== "Z"
		} catch {
			return false
		}
	})
}

/** Whether group `pgid` has no live member by `deadline`. */
async function groupGoneBy(pgid: number, deadline: number): Promise<boolean> {
	for (;;) {
		try {
			process.kill(-pgid, 0)
			if (liveMembers(pgid)?.length === 0) return true
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ESRCH") return true
		}
		if (performance.now() >= deadline) return false
		await sleep(50)
	}
}

/** Adds the rings `enclave` maps now; only while it runs, when its pid cannot name a stranger. */
function record(enclave: Spawned): void {
	if (!running(enclave)) return
	for (const ring of ringsOf(enclave.child.pid as number)) enclave.rings.set(ring.path, ring)
}

/**
 * Ends the group of an enclave that has just exited. Its native `bb` servers watch for their parent's death and remove
 * their rings, so the group gets the grace to empty, then SIGKILL; it never gets a graceful signal, which would reach
 * `bb` while its caller may still hash. Then removes, by inode, any recorded ring still there, as hardening. The fence
 * keeps @pp/run-isolation's killGroup out of tee-enclave, so this copy of its order is deliberate.
 */
async function settle(pgid: number, recorded: Map<string, Ring>): Promise<Settled> {
	try {
		// With its leader gone a live member keeps the number reserved, so a process holding it since is a stranger, and
		// this group has already ended.
		if (!(await groupGoneBy(pgid, performance.now() + GROUP_GRACE_MS)) && !exists(pgid)) {
			// A `bb` still here maps its rings, which its caller may have made before anything recorded them.
			for (const member of liveMembers(pgid) ?? []) for (const ring of ringsIn(member, pgid)) recorded.set(ring.path, ring)
			killGroupNow(pgid)
			if (!(await groupGoneBy(pgid, performance.now() + KILL_SETTLE_MS))) return { pgid, problem: "outlived SIGKILL" }
		}
		const stale = [...recorded.values()].filter(stillThere)
		for (const ring of stale) rmSync(ring.path, { force: true })
		return { pgid, stale }
	} catch (err) {
		return { pgid, problem: err instanceof Error ? err.message : "settling failed" }
	}
}

/** Tracks `child` from its spawn: its group is settled the moment it exits, whenever and however that is. */
function track(child: ChildProcess): Spawned {
	const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
	const rings = new Map<string, Ring>()
	const pgid = child.pid as number
	const enclave: Spawned = { child, rings, exited, settled: exited.then(() => settle(pgid, rings)) }
	void exited.then(() => spawned.delete(enclave))
	spawned.add(enclave)
	unreaped.push(enclave)
	return enclave
}

/** SIGTERM to the enclave alone; SIGKILL to its group only past the grace, while the enclave still holds its number. */
async function stop(enclave: Spawned): Promise<void> {
	record(enclave)
	enclave.child.kill("SIGTERM")
	await within(enclave.exited, REAP_GRACE_MS)
	if (running(enclave)) killGroupNow(enclave.child.pid as number)
}

/**
 * Stops every enclave `startChildEnclave` spawned that still runs, for a file's `afterAll`, then collects how each
 * enclave's group ended since the last reap: SIGTERM to the enclave, so each native `bb` bb.js started for it ends with
 * it and removes its own shared-memory rings, and SIGKILL only past the grace. Resolves with the recorded rings a group
 * left and its settling then removed, by inode, as hardening: none when every `bb` ended on its own. Rejects naming each
 * group that did not end cleanly, whose rings are left in place.
 */
export async function reapChildEnclaves(): Promise<Ring[]> {
	await Promise.all([...spawned].filter(running).map(stop))
	const ended = await Promise.all(
		unreaped
			.splice(0)
			.map(
				async (e): Promise<Settled> =>
					(await within(e.settled, SETTLED_MS)) ?? { pgid: e.child.pid as number, problem: "did not settle in time" },
			),
	)
	const problems = ended.flatMap((e) => ("problem" in e ? [`${e.pgid}: ${e.problem}`] : []))
	if (problems.length > 0) throw new Error(`process groups not reaped, their rings left in place: ${problems.join("; ")}`)
	return ended.flatMap((e) => ("stale" in e ? e.stale : []))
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
