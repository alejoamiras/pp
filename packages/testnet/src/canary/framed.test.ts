import { createServer, type Socket } from "node:net"
import type { AddressInfo } from "node:net"
import { SIGNER_ANSWER_MAX_BYTES, SignerUnreachable } from "@pp/bridge-core/policy-signer"
import { describe, expect, it, vi } from "vitest"
import { framedSigner, roundTrip } from "./framed"

/** A loopback host that hands each request's socket to `on`, closed after `f`. */
async function withHost<T>(on: (socket: Socket, request: Buffer) => void, f: (port: number) => Promise<T>): Promise<T> {
	const server = createServer((socket) => socket.once("data", (request) => on(socket, request)))
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
	try {
		return await f((server.address() as AddressInfo).port)
	} finally {
		server.close()
	}
}

const framed = (text: string) => {
	const body = Buffer.from(text)
	const head = Buffer.alloc(4)
	head.writeUInt32BE(body.length)
	return Buffer.concat([head, body])
}

/** Writes `bytes` one per piece, each once the one before has left, and keeps the connection open. */
const byteByByte = (socket: Socket, bytes: Buffer) => {
	socket.setNoDelay(true)
	socket.on("error", () => {})
	let sent = 0
	const next = () => {
		if (sent < bytes.length && !socket.destroyed) socket.write(bytes.subarray(sent, ++sent), () => setImmediate(next))
	}
	next()
}

describe("the framed transport", () => {
	it("frames the request, and takes the one framed answer even when it arrives in pieces with bytes after it", async () => {
		const answer = framed('{"ok":true}')
		const got = await withHost(
			(socket, request) => {
				expect(request).toEqual(framed("{}"))
				socket.write(answer.subarray(0, 3))
				setTimeout(() => socket.write(Buffer.concat([answer.subarray(3), Buffer.from("after")])), 20)
			},
			(port) => roundTrip(port, "{}"),
		)
		expect(got).toBe('{"ok":true}')
	})

	it("takes an answer of 8 KiB sent one byte per piece, copying what it holds about once", async () => {
		const text = "x".repeat(8 * 1024)
		const answer = framed(text)
		const concat = vi.spyOn(Buffer, "concat")
		const copy = vi.spyOn(Buffer.prototype, "copy")
		try {
			const got = await withHost(
				(socket) => byteByByte(socket, answer),
				(port) => roundTrip(port, "{}", 20_000),
			)
			expect(got).toBe(text)
			const joined = concat.mock.results.reduce((n, r) => n + (r.value as Buffer).length, 0)
			const copied = copy.mock.results.reduce((n, r) => n + (r.value as number), 0)
			expect(joined + copied).toBeLessThanOrEqual(2 * answer.length)
		} finally {
			concat.mockRestore()
			copy.mockRestore()
		}
	})

	it("gives up on a host that never answers in time, on a header over the cap at its fourth byte, and on a close", async () => {
		const silent = await withHost(
			() => {},
			(port) => roundTrip(port, "{}", 200).catch((e: Error) => e.message),
		)
		expect(silent).toBe("no whole answer within 200 ms")
		const head = Buffer.alloc(4)
		head.writeUInt32BE(SIGNER_ANSWER_MAX_BYTES + 1)
		const big = await withHost(
			(socket) => byteByByte(socket, head),
			(port) => roundTrip(port, "{}", 5_000).catch((e: Error) => e.message),
		)
		expect(big).toBe(`the answer declares ${SIGNER_ANSWER_MAX_BYTES + 1} bytes`)
		// Ends once the request arrives, so the close is a FIN after a read, never a reset racing the write.
		const e = await withHost(
			(socket) => socket.end(),
			(port) => framedSigner(port)("{}").catch((x: unknown) => x),
		)
		expect(e).toBeInstanceOf(SignerUnreachable)
		expect((e as { cause?: Error }).cause?.message).toBe("the connection closed unanswered")
	})
})
