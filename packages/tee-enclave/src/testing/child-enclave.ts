// The mock enclave as a child process, and its wire, for the test files that drive it. The image deletes `src/testing/`.
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"

import { type ChildProcess, spawn } from "node:child_process"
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

const spawned = new Set<ChildProcess>()

/** Kills every enclave `startChildEnclave` spawned that is still running, by its process group; for a file's `afterAll`. */
export function reapChildEnclaves(): void {
	for (const child of spawned) {
		if (child.exitCode === null && child.signalCode === null && child.pid) {
			try {
				process.kill(-child.pid, "SIGKILL")
			} catch (err) {
				// It may have exited since the check.
				if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err
			}
		}
	}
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
	spawned.add(child)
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
