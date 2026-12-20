// The mock enclave as a child process, and its wire, for the test files that drive it. The image deletes `src/testing/`.
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { killGroup, type OwnedChild, own } from "@pp/run-isolation/process"

import { type ChildProcess, spawn } from "node:child_process"
import { readFileSync, rmSync, statSync } from "node:fs"
import * as net from "node:net"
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

/** How long an enclave gets to end on SIGTERM before its group is killed. */
const REAP_GRACE_MS = 5_000

const spawned = new Set<OwnedChild>()

/**
 * Stops every enclave `startChildEnclave` spawned, each by its process group, for a file's `afterAll`: SIGTERM first, so
 * each native `bb` bb.js started in the group removes its own shared-memory rings, and SIGKILL only past the grace.
 * Resolves with the rings an enclave left and this then removed, by inode, as hardening: none when every enclave ended
 * on SIGTERM.
 */
export async function reapChildEnclaves(): Promise<Ring[]> {
	const left = await Promise.all(
		[...spawned].map(async (owned) => {
			spawned.delete(owned)
			const rings = owned.child.pid === undefined ? [] : ringsOf(owned.child.pid)
			await killGroup(owned, REAP_GRACE_MS)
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
	spawned.add(own(child))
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
