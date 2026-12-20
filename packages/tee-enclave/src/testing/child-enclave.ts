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

/** The rings `pid` shares with the native `bb` processes bb.js started for it: each is named for its caller. */
export function ringsOf(pid: number): Ring[] {
	try {
		const rings = new Map<string, number>()
		for (const line of readFileSync(`/proc/${pid}/maps`, "utf8").split("\n")) {
			const [, , , , inode, path] = line.trim().split(/\s+/)
			if (path?.startsWith(`/dev/shm/bb-sync-${pid}-`)) rings.set(path, Number(inode))
		}
		return [...rings].map(([path, inode]) => ({ path, inode }))
	} catch {
		return []
	}
}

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

/** How long an enclave's group gets to end on SIGTERM before it is killed. */
const REAP_GRACE_MS = 5_000

type Spawned = { child: ChildProcess; exited: Promise<void> }

const spawned = new Set<Spawned>()

const running = ({ child }: Spawned) => child.exitCode === null && child.signalCode === null

function exitedWithin({ exited }: Spawned, ms: number): Promise<boolean> {
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve(false), Math.max(0, ms))
		void exited.then(() => {
			clearTimeout(timer)
			resolve(true)
		})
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

/**
 * Signals group `pgid`, whose leader had pid `pgid`. Once that leader has exited a live member keeps the number reserved,
 * so a process holding it since is a stranger and the group is left alone.
 */
function signalGroup(enclave: Spawned, pgid: number, signal: NodeJS.Signals): void {
	if (!running(enclave) && exists(pgid)) return
	try {
		process.kill(-pgid, signal)
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err
	}
}

async function groupGoneBy(pgid: number, deadline: number): Promise<boolean> {
	for (;;) {
		try {
			process.kill(-pgid, 0)
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ESRCH") return true
		}
		if (performance.now() >= deadline) return false
		await sleep(20)
	}
}

/**
 * Ends `enclave`'s group: SIGTERM to the enclave alone, then to whatever of its group outlives it, SIGKILL past the grace.
 * A deliberate copy of @pp/run-isolation's killGroup order: the fence keeps tee-enclave from importing that workspace.
 */
async function stopGroup(enclave: Spawned, pgid: number): Promise<void> {
	const deadline = performance.now() + REAP_GRACE_MS
	if (running(enclave)) enclave.child.kill("SIGTERM")
	const leaderGone = await exitedWithin(enclave, REAP_GRACE_MS)
	if (leaderGone) signalGroup(enclave, pgid, "SIGTERM")
	if (leaderGone && (await groupGoneBy(pgid, deadline))) return
	signalGroup(enclave, pgid, "SIGKILL")
	await exitedWithin(enclave, REAP_GRACE_MS)
	await groupGoneBy(pgid, performance.now() + REAP_GRACE_MS)
}

/**
 * Stops every enclave `startChildEnclave` spawned, each by its process group, for a file's `afterAll`: SIGTERM first, so
 * each native `bb` bb.js started in the group removes its own shared-memory rings, and SIGKILL only past the grace.
 * Resolves with the rings an enclave left and this then removed, by inode, as hardening: none when every enclave ended
 * on SIGTERM.
 */
export async function reapChildEnclaves(): Promise<Ring[]> {
	const left = await Promise.all(
		[...spawned].map(async (enclave) => {
			spawned.delete(enclave)
			const pgid = enclave.child.pid
			if (pgid === undefined) return []
			const rings = ringsOf(pgid)
			await stopGroup(enclave, pgid)
			const stale = rings.filter(stillThere)
			for (const ring of stale) rmSync(ring.path, { force: true })
			return stale
		}),
	)
	return left.flat()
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
	spawned.add({ child, exited: new Promise((resolve) => child.once("exit", () => resolve())) })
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
	})
	return { child, port, output: () => output }
}
